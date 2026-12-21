import { z } from "zod";
import { framing } from "../ipc/framing.ts";
import { homePath } from "../home/paths.ts";
import { schema } from "../core/a.ts";

export const server = { z, framing, homePath, schema };
