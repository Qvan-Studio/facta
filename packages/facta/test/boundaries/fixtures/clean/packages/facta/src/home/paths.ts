import { join } from "node:path";
import { z } from "zod";
import { schema } from "../core/a.ts";

export const homePath = (name: string): string => join(z.string().parse(schema.parse(name)), "x");
