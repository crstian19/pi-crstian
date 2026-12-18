import { writeSync } from "node:fs";

type WriteFn = (fd: number, data: string) => number;

/**
 * Writes all of `text` to a file descriptor, looping on partial writes and retrying on EAGAIN
 * (a non-blocking pipe whose buffer is full). Returns once every byte is written or throws the
 * first non-EAGAIN error. `write` is injectable for tests.
 */
export function writeAllSync(fd: number, text: string, write: WriteFn = writeSync): void {
  let offset = 0;
  while (offset < text.length) {
    try {
      const written = write(fd, text.slice(offset));
      if (written > 0) {
        offset += written;
        continue;
      }
      throw new Error(`write to fd ${fd} returned ${written}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EAGAIN") continue;
      throw error;
    }
  }
}