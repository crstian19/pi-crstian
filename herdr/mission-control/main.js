// Mission control: goal, what waits on you, tasks and pull requests of the focused agent.
// Reads the state the pi-crstian `mission` extension writes, here or on another machine.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, exec, focused, home, keys, layout, nextCommand, readTextFile, run, terminals, theme, window } from "herdr";
import { clock, duration, isWebLink, keyAction, locate, onScreen, parseMission, shortcut, took } from "./view.js";

const LOCAL_MS = 2000;
const REMOTE_MS = 6000;
const REMOTE_TIMEOUT_MS = 5000;
const CLOCK_MS = 30_000;

const BLOCK = "mission-control";

const STATUS = {
  working: { label: "Working", color: "working" },
  asking: { label: "Needs you", color: "blocked" },
  idle: { label: "Idle", color: "idle" },
  ended: { label: "Ended", color: "dim" },
};

const openLink = (url) => {
  if (isWebLink(url)) exec(window()?.platform === "macos" ? "open" : "xdg-open", [url]).catch(() => null);
};

async function readState({ machine, path }) {
  if (!machine) return readTextFile(`${home()}/${path}`);
  const { code, stdout } = await exec("cat", [path], { on: machine, timeout: REMOTE_TIMEOUT_MS });
  return code === 0 ? stdout : null;
}

export default class MissionControl extends View {
  init(_props, cx) {
    Object.assign(this, { address: null, raw: null, mission: null, reading: null, readAt: 0 });
    cx.timer.every(LOCAL_MS, (cx) => this.refresh(cx));
    cx.timer.every(CLOCK_MS, (cx) => cx.notify());
    this.at = 0;
    this.links = [];
    this.stops = [];
    this.keyboard = false;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.refresh(cx);
    // pane.go gives the panel the keyboard with this command.
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) !== "focus") continue;
        this.keyboard = true;
        this.handle.focus();
        cx.notify();
      }
    });
  }

  key(event, cx) {
    const { control, alt, platform } = event.modifiers;
    if (control || alt || platform) return;
    const action = keyAction(event.key, { at: this.at, links: this.mission ? this.links : [] });
    if (!action) return;
    cx.stop_propagation();
    if (action.type === "select") {
      this.at = action.to;
      // From the first row the goal above it comes back too.
      this.scroll.scroll_to_item(action.to === 0 ? 0 : (this.stops[action.to] ?? 0));
      cx.notify();
    } else if (action.type === "open") openLink(action.url);
    else if (action.type === "leave") this.leave();
    else if (action.type === "hide") this.hide();
  }

  // Gives the keyboard back to the pane it came from.
  leave() {
    this.keyboard = false;
    const pane = focused()?.pane;
    if (pane) run("pane.focus", { pane });
    else run("pane.go", { direction: "left" });
  }

  // Hiding it with the keyboard in it would leave the keys nowhere.
  hide() {
    if (this.handle.is_focused()) this.leave();
    run("layout.hide", { id: BLOCK });
  }

  // A focused shell or file panel keeps the last agent on screen; a sub-agent shows itself.
  follow() {
    const address = onScreen(focused(), layout());
    const isAgent = agents().some((agent) => agent.address === address) || terminals().some((t) => t.address === address && t.program?.agent);
    return isAgent ? address : this.address;
  }

  refresh(cx) {
    if (window()?.visible === false) return;
    if (this.keyboard && !this.handle.is_focused()) {
      this.keyboard = false; // Left with another key or a click elsewhere.
      cx.notify();
    }
    const address = this.follow();
    const moved = address !== this.address;
    if (moved) Object.assign(this, { address, raw: null, mission: null, readAt: 0, at: 0 });
    const place = locate(address);
    if (moved) cx.notify();
    if (!place || this.reading === address) return;
    if (place.machine && Date.now() - this.readAt < REMOTE_MS) return;

    this.reading = address;
    cx.spawn(async (cx) => {
      let raw = null;
      try {
        raw = await readState(place);
      } catch {
        raw = this.raw; // The machine is offline: keep what it last said.
      }
      if (this.reading === address) this.reading = null;
      if (address !== this.address) return; // The focus moved on meanwhile.
      this.readAt = Date.now();
      if (raw === this.raw) return;
      Object.assign(this, { raw, mission: parseMission(raw) });
      cx.notify();
    });
  }

  // The flat list the body draws, so that every row can be scrolled to: its headings and rows.
  lines(t, mission, now) {
    const age = (at) => (at === null ? "" : duration(now - at));
    const task = (mark, color, strong, note) => (item) => ({ mark, color, text: item.text, note: note(item), strong });
    const sections = [
      { title: "Needs you", color: t.blocked, rows: mission.needs.map(task("!", t.blocked, true, (need) => age(need.since))) },
      { title: "In progress", rows: mission.doing.map(task("●", t.working, true, (doing) => age(doing.startedAt))) },
      { title: "Pull requests", rows: mission.prs.map((pr) => ({ mark: "↗", color: t.accent, text: pr.label, note: clock(pr.openedAt, now), url: pr.url, strong: true })) },
      { title: "Not started", rows: mission.next.map(task("○", t.dim, false, () => "")) },
      { title: "Done", rows: mission.done.map(task("✓", t.done, false, took)) },
    ];
    if (mission.doneHidden) sections.at(-1).rows.push({ mark: "", color: t.dim, text: `and ${mission.doneHidden} more` });
    return sections.filter(({ rows }) => rows.length).flatMap(({ title, color = t.dim, rows }) => [{ title, color }, ...rows]);
  }

  row(t, { mark, color, text, note, strong = false, url }, index) {
    return h_flex().id(`mission-row-${index}`).items_start().flex_none().gap(8).px(6).py(3).mx(-6).rounded(6).text_size(12.5)
      .when(this.keyboard && index === this.at, (el) => el.bg(t.selected))
      .when(Boolean(url), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click(() => openLink(url)))
      .child(div().w(10).flex_none().text_color(color).child(mark))
      .child(div().flex_1().min_w(0).text_color(url ? t.accent : strong ? t.foreground : t.muted).child(text))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(note)));
  }

  header(t, mission) {
    const status = STATUS[mission?.status] ?? STATUS.idle;
    return h_flex().h(30).px(12).flex_none().items_center().gap(8).border_b(1).border_color(t.border).text_size(12)
      .child(div().flex_1().font_semibold().text_color(t.foreground).child("Mission control"))
      .when(Boolean(mission), (el) => el.child(div().text_size(11).text_color(t[status.color] ?? t.dim).child(status.label)))
      .child(div().id("mission-hide").size(20).flex_none().flex().items_center().justify_center().rounded(5).text_color(t.dim)
        .hover((el) => el.bg(t.hover).text_color(t.foreground))
        .tooltip(["Hide", shortcut(keys(), `layout.toggle:${BLOCK}`)].filter(Boolean).join("  "))
        .on_click(() => this.hide()).child("×"));
  }

  progress(t, { closed, total }) {
    if (!total) return null;
    return h_flex().items_center().gap(8)
      .child(h_flex().flex_1().h(4).rounded(2).bg(t.border)
        .child(div().h(4).rounded(2).bg(t.accent).w(`${(100 * closed) / total}%`)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${closed}/${total}`));
  }

  body(t, mission) {
    const now = Date.now();
    const lines = this.lines(t, mission, now);
    const rows = lines.filter((line) => !line.title);
    this.links = rows.map((row) => row.url ?? null);
    this.stops = rows.map((row) => lines.indexOf(row) + 1); // The goal is the first child.
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    return v_flex().id("mission-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).p(12)
      .child(v_flex().flex_none().gap(8)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(mission.goal || "No goal yet"))
        .children([this.progress(t, mission.progress)].filter(Boolean)))
      .children(lines.map((line) => (line.title
        ? div().flex_none().pt(16).pb(3).text_size(11).font_semibold().text_color(line.color).child(line.title)
        : this.row(t, line, rows.indexOf(line)))))
      .child(div().flex_none().pt(16).text_size(11).text_color(t.dim).child(`Updated ${clock(mission.updatedAt, now)}`));
  }

  render() {
    const t = theme();
    const { mission } = this;
    return v_flex().id("mission-control").track_focus(this.handle).on_key_down((event, cx) => this.key(event, cx))
      // A click here must not take the keyboard from the terminal you were typing in.
      .on_mouse_up("left", () => { if (this.handle.is_focused()) this.leave(); })
      .size_full().bg(t.background).border(1).border_color(t.border).focus((el) => el.border_color(t.accent)).rounded(10).overflow_hidden()
      .child(this.header(t, mission))
      .child(mission ? this.body(t, mission) : div().p(12).text_size(12.5).text_color(t.dim).child("Nothing tracked for this agent yet. The panel follows the pi agent you focus."));
  }
}
