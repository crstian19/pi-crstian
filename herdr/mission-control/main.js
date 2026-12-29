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
    this.refresh(cx);
    this.at = 0;
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    // pane.go gives the panel the keyboard with this command.
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) !== "focus") continue;
        this.handle.focus();
        cx.notify();
      }
    });
  }

  key(event, cx) {
    const { control, alt, platform } = event.modifiers;
    if (control || alt || platform) return;
    const action = keyAction(event.key, { at: this.at, sections: this.mission ? this.sections : 0, prs: this.mission?.prs ?? [] });
    if (!action) return;
    cx.stop_propagation();
    if (action.type === "scroll") {
      this.at = action.to;
      this.scroll.scroll_to_item(action.to);
      cx.notify();
    } else if (action.type === "open") openLink(action.url);
    else if (action.type === "leave") run("pane.go", { direction: "left" });
    else if (action.type === "hide") this.hide();
  }

  // Hiding it with the keyboard in it would leave the keys nowhere.
  hide() {
    if (this.handle.is_focused()) run("pane.go", { direction: "left" });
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

  section(t, title, rows, color = t.dim) {
    if (!rows.length) return null;
    return v_flex().gap(6)
      .child(div().text_size(11).font_semibold().text_color(color).child(title))
      .children(rows);
  }

  row(t, { mark, color, text, note, strong = false }) {
    return h_flex().items_start().gap(8).text_size(12.5)
      .child(div().w(10).flex_none().text_color(color).child(mark))
      .child(div().flex_1().min_w(0).text_color(strong ? t.foreground : t.muted).child(text))
      .when(Boolean(note), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(note)));
  }

  prRow(t, pr, now) {
    return h_flex().id(`pr-${pr.url}`).items_center().gap(8).px(6).py(4).mx(-6).rounded(6).text_size(12.5)
      .hover((el) => el.bg(t.hover))
      .on_click(() => openLink(pr.url))
      .child(div().flex_1().min_w(0).truncate().text_color(t.accent).child(`${pr.label} ↗`))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(clock(pr.openedAt, now)));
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
    const age = (at) => (at === null ? "" : duration(now - at));
    const more = mission.doneHidden ? [this.row(t, { mark: "", color: t.dim, text: `and ${mission.doneHidden} more` })] : [];
    const sections = [
      this.section(t, "Needs you", mission.needs.map((need) => this.row(t, { mark: "!", color: t.blocked, text: need.text, note: age(need.since), strong: true })), t.blocked),
      this.section(t, "In progress", mission.doing.map((task) => this.row(t, { mark: "●", color: t.working, text: task.text, note: age(task.startedAt), strong: true }))),
      this.section(t, "Pull requests", mission.prs.map((pr) => this.prRow(t, pr, now))),
      this.section(t, "Not started", mission.next.map((task) => this.row(t, { mark: "○", color: t.dim, text: task.text }))),
      this.section(t, "Done", [...mission.done.map((task) => this.row(t, { mark: "✓", color: t.done, text: task.text, note: took(task) })), ...more]),
    ].filter(Boolean);
    this.sections = sections.length + 2; // The goal above them and the date below.
    return v_flex().id("mission-body").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).p(12).gap(16)
      .child(v_flex().gap(8)
        .child(div().text_size(14).font_semibold().text_color(t.foreground).child(mission.goal || "No goal yet"))
        .children([this.progress(t, mission.progress)].filter(Boolean)))
      .children(sections)
      .child(div().text_size(11).text_color(t.dim).child(`Updated ${clock(mission.updatedAt, now)}`));
  }

  render() {
    const t = theme();
    const { mission } = this;
    return v_flex().id("mission-control").track_focus(this.handle).on_key_down((event, cx) => this.key(event, cx))
      .size_full().bg(t.background).border(1).border_color(t.border).focus((el) => el.border_color(t.accent)).rounded(10).overflow_hidden()
      .child(this.header(t, mission))
      .child(mission ? this.body(t, mission) : div().p(12).text_size(12.5).text_color(t.dim).child("Nothing tracked for this agent yet. The panel follows the pi agent you focus."));
  }
}
