import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(root, relPath), 'utf8');
}

function exists(relPath) {
  return fs.existsSync(path.join(root, relPath));
}

test('capacitor.config.json defines Polyglot Live iOS bundle metadata and webDir', () => {
  const config = JSON.parse(readText('capacitor.config.json'));
  assert.equal(config.appId, 'com.polyglotlive.ios');
  assert.equal(config.appName, 'Polyglot Live');
  assert.equal(config.webDir, 'www');
});

test('GitHub Actions workflow builds unsigned Release .ipa without local Mac/Xcode', () => {
  const workflow = readText('.github/workflows/build-ios-ipa.yml');
  assert.match(workflow, /runs-on:\s*macos-latest/);
  assert.match(workflow, /node-version:\s*'?22'?/);
  assert.match(workflow, /npm install --no-save[^\n]*@capacitor\/core@7[^\n]*@capacitor\/cli@7[^\n]*@capacitor\/ios@7/);
  assert.match(workflow, /npx cap sync ios/);
  assert.match(workflow, /xcodebuild[\s\S]*-project ios\/App\/App\.xcodeproj[\s\S]*-scheme App[\s\S]*-configuration Release[\s\S]*-sdk iphoneos[\s\S]*archive/);
  assert.match(workflow, /CODE_SIGN_IDENTITY=""/);
  assert.match(workflow, /CODE_SIGNING_REQUIRED=NO/);
  assert.match(workflow, /CODE_SIGNING_ALLOWED=NO/);
  assert.match(workflow, /Payload\/App\.app/);
  assert.match(workflow, /PolyglotLive-unsigned\.ipa/);
  assert.match(workflow, /uses:\s*actions\/upload-artifact@v4/);
});

test('Windows-to-iPhone installation guide covers iPhone 13-17, Sideloadly, AltStore/SideStore, Developer Mode, and PWA fallback', () => {
  const doc = readText('docs/INSTALL_WINDOWS_TO_IPHONE.md');
  for (const model of ['iPhone 13', 'iPhone 14', 'iPhone 15', 'iPhone 16', 'iPhone 17']) {
    assert.ok(doc.includes(model), `expected guide to cover ${model}`);
  }
  assert.match(doc, /Sideloadly/i);
  assert.match(doc, /AltStore/i);
  assert.match(doc, /SideStore/i);
  assert.match(doc, /Developer Mode/i);
  assert.match(doc, /VPN & Device Management/i);
  assert.match(doc, /PolyglotLive-unsigned\.ipa/);
  assert.match(doc, /Add to Home Screen/i);
  assert.match(doc, /IPHONEOS_DEPLOYMENT_TARGET = 15\.0/);
});

test('ios/App Xcode project, SPM package, Info.plist, Swift plugin, Storyboards, and AppIcon are valid and consistent', () => {
  const requiredPaths = [
    'ios/App/CapApp-SPM/Package.swift',
    'ios/App/App.xcodeproj/project.pbxproj',
    'ios/App/App/Info.plist',
    'ios/App/App/AppDelegate.swift',
    'ios/App/App/MainViewController.swift',
    'ios/App/App/PolyglotNativePlugin.swift',
    'ios/App/App/capacitor.config.json',
    'ios/App/App/public/.gitkeep',
    'ios/App/App/Assets.xcassets/Contents.json',
    'ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json',
    'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png',
    'ios/App/App/Base.lproj/Main.storyboard',
    'ios/App/App/Base.lproj/LaunchScreen.storyboard',
  ];
  for (const rel of requiredPaths) {
    assert.ok(exists(rel), `missing required iOS file: ${rel}`);
  }

  // CapApp-SPM Package.swift
  const pkg = readText('ios/App/CapApp-SPM/Package.swift');
  assert.match(pkg, /\.iOS\(\.v15\)/);
  assert.match(pkg, /"\.\.\/\.\.\/\.\.\/node_modules\/@capacitor\/ios"/);
  assert.match(pkg, /name:\s*"Capacitor"/);
  assert.match(pkg, /name:\s*"Cordova"/);

  // Info.plist
  const plist = readText('ios/App/App/Info.plist');
  assert.match(plist, /<key>CFBundleDisplayName<\/key>\s*<string>Polyglot Live<\/string>/);
  assert.match(plist, /<key>NSMicrophoneUsageDescription<\/key>\s*<string>[^<]+<\/string>/);
  assert.match(plist, /<key>UIBackgroundModes<\/key>\s*<array>\s*<string>audio<\/string>\s*<\/array>/);
  assert.match(plist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.match(plist, /<key>UILaunchStoryboardName<\/key>\s*<string>LaunchScreen<\/string>/);
  assert.match(plist, /<key>UIMainStoryboardFile<\/key>\s*<string>Main<\/string>/);

  // Main.storyboard -> MainViewController
  const mainStoryboard = readText('ios/App/App/Base.lproj/Main.storyboard');
  assert.match(mainStoryboard, /customClass="MainViewController"/);
  assert.match(mainStoryboard, /customModule="App"/);

  // MainViewController.swift registers PolyglotNativePlugin
  const mainVc = readText('ios/App/App/MainViewController.swift');
  assert.match(mainVc, /class\s+MainViewController:\s*CAPBridgeViewController/);
  assert.match(mainVc, /bridge\?\.registerPluginInstance\(PolyglotNativePlugin\(\)\)/);

  // PolyglotNativePlugin.swift implements required methods and iOS security/audio behaviors
  const pluginSwift = readText('ios/App/App/PolyglotNativePlugin.swift');
  assert.match(pluginSwift, /public\s+let\s+jsName\s*=\s*"PolyglotNative"/);
  for (const method of [
    'getAudioSessionInfo',
    'configureAudioSession',
    'saveSecret',
    'loadSecret',
    'deleteSecret',
    'wsConnect',
    'wsSend',
    'wsClose',
    'shareFile',
    'openExternal',
    'setIdleTimerDisabled',
    'startOAuthSession',
  ]) {
    assert.match(pluginSwift, new RegExp(`CAPPluginMethod\\(name:\\s*"${method}"`), `missing CAPPluginMethod ${method}`);
    assert.match(pluginSwift, new RegExp(`@objc\\s+func\\s+${method}\\(`), `missing @objc func ${method}`);
  }
  assert.match(pluginSwift, /kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly/);
  assert.match(pluginSwift, /\.playAndRecord/);
  assert.match(pluginSwift, /mode:\s*\.measurement/);
  assert.match(pluginSwift, /mode:\s*\.videoRecording/);
  assert.match(pluginSwift, /isInputGainSettable/);
  assert.match(pluginSwift, /setInputGain/);
  assert.match(pluginSwift, /setPreferredPolarPattern/);
  assert.match(pluginSwift, /\.omnidirectional/);
  assert.match(pluginSwift, /URLSessionWebSocketTask/);
  assert.match(pluginSwift, /UIActivityViewController/);
  assert.match(pluginSwift, /popoverPresentationController/);
  assert.match(pluginSwift, /isIdleTimerDisabled/);
  assert.match(pluginSwift, /import\s+AuthenticationServices/);
  assert.match(pluginSwift, /ASWebAuthenticationSession/);

  // project.pbxproj integrity: UUIDs, build phases, SPM ref, deployment target 15.0
  const pbx = readText('ios/App/App.xcodeproj/project.pbxproj');
  assert.match(pbx, /IPHONEOS_DEPLOYMENT_TARGET = 15\.0;/);
  assert.match(pbx, /PRODUCT_BUNDLE_IDENTIFIER = com\.polyglotlive\.ios;/);
  assert.match(pbx, /XCLocalSwiftPackageReference "CapApp-SPM"/);
  assert.match(pbx, /XCSwiftPackageProductDependency[\s\S]*productName = CapApp-SPM;/);
  assert.match(pbx, /AppDelegate\.swift in Sources/);
  assert.match(pbx, /MainViewController\.swift in Sources/);
  assert.match(pbx, /PolyglotNativePlugin\.swift in Sources/);
  assert.match(pbx, /public in Resources/);
  assert.match(pbx, /capacitor\.config\.json in Resources/);

  // Verify every PBXBuildFile references an existing PBXFileReference or XCSwiftPackageProductDependency UUID.
  const declaredIds = new Set();
  for (const m of pbx.matchAll(/^\t\t([0-9A-F]{24})\s+\/\*[^*]+\*\/\s*=\s*\{/gm)) {
    declaredIds.add(m[1]);
  }
  for (const m of pbx.matchAll(/fileRef = ([0-9A-F]{24})/g)) {
    assert.ok(declaredIds.has(m[1]), `missing fileRef UUID ${m[1]} in project.pbxproj`);
  }
  for (const m of pbx.matchAll(/productRef = ([0-9A-F]{24})/g)) {
    assert.ok(declaredIds.has(m[1]), `missing productRef UUID ${m[1]} in project.pbxproj`);
  }
  // Verify every PBXFileReference under App/ points to an existing file or folder.
  for (const m of pbx.matchAll(/isa = PBXFileReference;[^}]*\bpath = ([^;]+);/g)) {
    const refPath = m[1].replace(/^"|"$/g, '');
    if (refPath === 'App.app') continue;
    assert.ok(exists(path.posix.join('ios/App/App', refPath)), `PBXFileReference missing on disk: ios/App/App/${refPath}`);
  }

  // AppIcon-1024.png valid PNG signature and 1024x1024 IHDR dimensions
  const iconJson = JSON.parse(readText('ios/App/App/Assets.xcassets/AppIcon.appiconset/Contents.json'));
  assert.equal(iconJson.images[0].filename, 'AppIcon-1024.png');
  const iconBuf = fs.readFileSync(path.join(root, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png'));
  assert.deepEqual([...iconBuf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(iconBuf.toString('ascii', 12, 16), 'IHDR');
  assert.equal(iconBuf.readUInt32BE(16), 1024);
  assert.equal(iconBuf.readUInt32BE(20), 1024);
});
