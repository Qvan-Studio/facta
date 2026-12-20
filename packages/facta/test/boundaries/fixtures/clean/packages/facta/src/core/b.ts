import type { Header } from "../../../protocol/src/index.ts";
import { schema } from "./a.ts";

export const parse = (input: unknown): Header => ({ id: schema.parse(input) });
