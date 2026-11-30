import { once } from "node:events";
import type { Writable } from "node:stream";

import type { WorkerResponse } from "./types.ts";

export async function writeResponse(
  output: Writable,
  response: WorkerResponse<object>,
): Promise<void> {
  const line = `${JSON.stringify(response)}\n`;

  if (!output.write(line)) {
    await once(output, "drain");
  }
}