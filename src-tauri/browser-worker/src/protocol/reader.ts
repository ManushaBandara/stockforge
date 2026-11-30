import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

export async function* readJsonLines(input: Readable): AsyncGenerator<string> {
  const lines = createInterface({ input, crlfDelay: Infinity });

  for await (const line of lines) {
    yield line;
  }
}