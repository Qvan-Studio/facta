// Detects a source build in an install log. node-gyp prints lines such as "gyp info it worked",
// "gyp http GET ...", "gyp warn ...", "gyp ERR! build error"; npm may prefix them ("npm error gyp
// ERR! ...", "npm info run pkg@1 install ... gyp info ..." or a timestamp). The command echo
// "> prebuild-install || node-gyp rebuild --release" appears even when a prebuilt binary was
// downloaded, so it must not count: it contains "node-gyp rebuild", not "gyp <level>".
const GYP_LINE = /(^|[\s\]:>])gyp (info|http|warn|ERR!|verb)(\s|$)/m;

/** @param {string} log */
export function looksCompiledFromSource(log) {
  return GYP_LINE.test(log);
}
