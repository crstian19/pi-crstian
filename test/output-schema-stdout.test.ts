import { describe, expect, it } from "vitest";
import { writeAllSync } from "../extensions/output-schema/stdout.ts";

describe("writeAllSync", () => {
  it("writes everything in one call when the fd accepts it all", () => {
    const seen: Array<[number, string]> = [];
    writeAllSync(1, "hello", (fd, data) => {
      seen.push([fd, data]);
      return data.length;
    });
    expect(seen).toEqual([[1, "hello"]]);
  });

  it("loops on partial writes until every byte is out", () => {
    const text = "0123456789";
    let offset = 0;
    const chunks: string[] = [];
    writeAllSync(1, text, (_fd, data) => {
      const take = Math.min(offset === 0 ? 3 : offset === 3 ? 4 : 2, data.length);
      chunks.push(data.slice(0, take));
      offset += take;
      return take;
    });
    expect(chunks.join("")).toBe(text);
    expect(chunks).toHaveLength(4);
  });

  it("retries on EAGAIN instead of dropping the payload", () => {
    let attempts = 0;
    writeAllSync(1, "payload", (_fd, data) => {
      attempts++;
      if (attempts === 1) {
        const error = new Error("resource busy") as NodeJS.ErrnoException;
        error.code = "EAGAIN";
        throw error;
      }
      if (attempts === 2) {
        const error = new Error("resource busy") as NodeJS.ErrnoException;
        error.code = "EAGAIN";
        throw error;
      }
      return data.length;
    });
    expect(attempts).toBe(3);
  });

  it("propagates non-EAGAIN errors", () => {
    expect(() => writeAllSync(1, "x", () => {
      throw new Error("EBADF");
    })).toThrow("EBADF");
  });

  it("throws when the fd silently accepts zero bytes", () => {
    expect(() => writeAllSync(1, "x", () => 0)).toThrow("returned 0");
  });

  it("does nothing for empty text", () => {
    let called = false;
    writeAllSync(1, "", () => {
      called = true;
      return 0;
    });
    expect(called).toBe(false);
  });
});