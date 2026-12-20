import { z } from "zod";
import { schema } from "../core/a.ts";

export const remember = (input: unknown): string => z.string().parse(schema.parse(input));
