import { join } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";
import { paths } from "../../home/paths.ts";
import { template } from "../../hook/settings-template.ts";
import { exec } from "../exec.ts";

export const step = { join, parse, z, paths, template, exec };
