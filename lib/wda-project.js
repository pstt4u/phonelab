// Gives the iPhone helper app its own id in a copy of its Xcode project: node wda-project.js <project.pbxproj> <id>
// Only the target for the iPhone is changed: tvOS and watchOS use the same id by default, so a text replace would not do.
const fs = require('fs');
const { execFileSync } = require('child_process');

const [file, id] = process.argv.slice(2);
const project = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { maxBuffer: 64 * 1024 * 1024 }));
const all = project.objects;
const target = Object.values(all).find((x) => x.isa === 'PBXNativeTarget' && x.name === 'WebDriverAgentRunner');
if (!target) throw new Error('no target WebDriverAgentRunner');
for (const c of all[target.buildConfigurationList].buildConfigurations) all[c].buildSettings.PRODUCT_BUNDLE_IDENTIFIER = id;
fs.writeFileSync(file, JSON.stringify(project));
execFileSync('/usr/bin/plutil', ['-convert', 'xml1', file]); // Xcode reads XML, not JSON
