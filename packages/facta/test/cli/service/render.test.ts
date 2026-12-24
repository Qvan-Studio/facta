import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeText, encodeUtf16Le } from "../../../src/cli/service/escape.ts";
import { homeInPlist, renderLaunchd } from "../../../src/cli/service/render-launchd.ts";
import { homeInUnit, renderSystemd } from "../../../src/cli/service/render-systemd.ts";
import { commandInTask, renderTaskXml } from "../../../src/cli/service/render-task-xml.ts";
import { serviceSpec } from "../../../src/cli/service/spec.ts";
import type { ServiceSpec } from "../../../src/cli/service/types.ts";

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "golden");
const golden = (name: string): Promise<string> => readFile(join(GOLDEN, name), "utf8");

const paths = (home: string, sep = "/") => ({ home, logsDir: `${home}${sep}logs` });
const mac = serviceSpec("darwin", paths("/Users/alex/.facta"));
const linux = serviceSpec("linux", paths("/home/alex/.facta"));
const windows = serviceSpec("win32", paths("C:\\Users\\alex\\.facta", "\\"));
const USER = "DESKTOP\\alex";

/** Every character the three formats treat specially. */
const AWKWARD = `/Users/alex/a & <b> 100% "c" 'd' \\e`;
const awkward = (platform: NodeJS.Platform): ServiceSpec => serviceSpec(platform, paths(AWKWARD));

describe("the service definitions", () => {
  it("match the golden files", async () => {
    expect(renderLaunchd(mac)).toBe(await golden("facta.plist"));
    expect(renderSystemd(linux)).toBe(await golden("facta.service"));
    expect(renderTaskXml(windows, USER)).toBe(await golden("facta-task.xml"));
  });

  it("escape XML in the plist and give the home back", () => {
    const plist = renderLaunchd(awkward("darwin"));
    expect(plist).toContain("a &amp; &lt;b&gt; 100% &quot;c&quot; &apos;d&apos;");
    expect(plist).not.toContain("<b>");
    expect(homeInPlist(plist)).toBe(AWKWARD);
  });

  it("escape %, quotes and backslashes in the unit and give the home back", () => {
    const unit = renderSystemd(awkward("linux"));
    expect(unit).toContain('100%% \\"c\\" \'d\' \\\\e');
    expect(unit).toContain(`ExecStart="/Users/alex/a & <b> 100%% \\"c\\"`);
    expect(homeInUnit(unit)).toBe(AWKWARD);
  });

  it("turn systemd's variable expansion off for a program path with a $", () => {
    expect(renderSystemd(serviceSpec("linux", paths("/home/alex/$x")))).toContain('ExecStart=:"/home/alex/$x/current/bin/facta" daemon\n');
  });

  it("refuse a line break, which no unit can hold", () => {
    expect(() => renderSystemd(serviceSpec("linux", paths("/home/alex/a\nb")))).toThrow(/line break/);
  });

  it("escape XML in the task and give the command back", () => {
    const xml = renderTaskXml(serviceSpec("win32", paths("C:\\Users\\A & <B>\\.facta", "\\")), USER);
    expect(xml).toContain("A &amp; &lt;B&gt;");
    expect(commandInTask(xml)).toBe("C:\\Users\\A & <B>\\.facta\\current\\bin\\facta.cmd");
  });

  it("write the task as UTF-16LE with a byte order mark", () => {
    const bytes = encodeUtf16Le("<a>é</a>");
    expect([bytes[0], bytes[1], bytes[2], bytes[3]]).toEqual([0xff, 0xfe, 0x3c, 0x00]);
    expect(decodeText(bytes)).toBe("<a>é</a>");
    expect(decodeText(Buffer.from("plain é"))).toBe("plain é");
  });
});
