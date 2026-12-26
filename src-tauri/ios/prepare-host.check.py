import importlib.util
from pathlib import Path
import plistlib
import tempfile
import unittest
import sys

sys.dont_write_bytecode = True

SOURCE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("prepare_host", SOURCE / "prepare-host.py")
host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(host)

AIDS = "com.apple.developer.nfc.readersession.iso7816.select-identifiers"
FORMATS = "com.apple.developer.nfc.readersession.formats"


class IosHostTests(unittest.TestCase):
    def fixture(self, root):
        app = root / "arkade_iOS"
        app.mkdir()
        project = root / "arkade.xcodeproj"
        project.mkdir()
        (root / "Sources").mkdir()
        manifest = "PrivacyInfo.xcprivacy"
        (root / "Sources" / manifest).write_bytes((SOURCE / "resources" / manifest).read_bytes())
        (project / "project.pbxproj").write_text(
            '/* PrivacyInfo.xcprivacy in Resources */\n'
            'CODE_SIGN_ENTITLEMENTS = "arkade_iOS/arkade_iOS.entitlements";\n'
            'IPHONEOS_DEPLOYMENT_TARGET = 15.0;\n', encoding="utf-8"
        )
        with (app / "Info.plist").open("wb") as output:
            plistlib.dump({"ExistingWork": "retained", "NSCameraUsageDescription": "Custom camera text"}, output)
        with (app / "arkade_iOS.entitlements").open("wb") as output:
            plistlib.dump({"ExistingCapability": True, "com.apple.security.application-groups": ["group.io.arkade.tests"]}, output)
        return app, project

    def test_additive_preparation_is_idempotent_and_retains_xcode_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app, project = self.fixture(root)
            project_before = (project / "project.pbxproj").read_bytes()
            manifest = root / "Sources" / "PrivacyInfo.xcprivacy"
            custom = host.read_plist(manifest)
            custom["NSPrivacyTracking"] = False
            manifest.write_bytes(plistlib.dumps(custom))
            host.prepare(root)
            host.prepare(root, check=True)
            self.assertEqual(host.read_plist(manifest), custom)
            info = host.read_plist(app / "Info.plist")
            self.assertEqual(info["ExistingWork"], "retained")
            scene = info["UIApplicationSceneManifest"]
            self.assertFalse(scene["UIApplicationSupportsMultipleScenes"])
            sessions = scene["UISceneConfigurations"]["UIWindowSceneSessionRoleApplication"]
            self.assertEqual(sessions[0]["UISceneDelegateClassName"], "TaoSceneDelegate")
            self.assertEqual(info["NSCameraUsageDescription"], "Custom camera text")
            self.assertEqual(info["CFBundleURLTypes"][0]["CFBundleURLSchemes"], ["bitcoin", "lightning", "arkade", "web+arkade"])
            entitlements = host.read_plist(app / "arkade_iOS.entitlements")
            self.assertTrue(entitlements["ExistingCapability"])
            self.assertEqual(entitlements["com.apple.security.application-groups"], ["group.io.arkade.tests"])
            self.assertEqual((project / "project.pbxproj").read_bytes(), project_before)
            bytes_before = (app / "Info.plist").read_bytes()
            host.prepare(root)
            self.assertEqual((app / "Info.plist").read_bytes(), bytes_before)

    def test_privacy_manifest_covers_local_data_and_user_selected_files(self):
        manifest = host.read_plist(SOURCE / "resources" / "PrivacyInfo.xcprivacy")
        reasons = {entry["NSPrivacyAccessedAPIType"]: entry["NSPrivacyAccessedAPITypeReasons"]
                   for entry in manifest["NSPrivacyAccessedAPITypes"]}
        self.assertEqual(reasons["NSPrivacyAccessedAPICategoryFileTimestamp"], ["C617.1", "3B52.1"])
        self.assertEqual(reasons["NSPrivacyAccessedAPICategorySystemBootTime"], ["35F9.1"])

    def test_missing_or_unbundled_manifest_is_refused_before_any_write(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app, project = self.fixture(root)
            info_before = (app / "Info.plist").read_bytes()
            manifest = root / "Sources" / "PrivacyInfo.xcprivacy"
            manifest.write_bytes(plistlib.dumps({}))
            with self.assertRaisesRegex(ValueError, "Review Sources/PrivacyInfo"):
                host.prepare(root)
            manifest.unlink()
            with self.assertRaisesRegex(ValueError, "regular generated plist"):
                host.prepare(root)
            pbx = project / "project.pbxproj"
            pbx.write_text(pbx.read_text().replace("PrivacyInfo.xcprivacy in Resources", ""))
            with self.assertRaisesRegex(ValueError, "Copy Bundle Resources"):
                host.prepare(root)
            self.assertEqual((app / "Info.plist").read_bytes(), info_before)

    def test_conflicting_backup_policy_fails_before_any_write(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app, _ = self.fixture(root)
            path = app / "Info.plist"
            info = host.read_plist(path)
            info["UIFileSharingEnabled"] = True
            with path.open("wb") as output:
                plistlib.dump(info, output)
            before = {file: file.read_bytes() for file in app.iterdir()}
            with self.assertRaisesRegex(ValueError, "must remain false"):
                host.prepare(root)
            self.assertEqual(before, {file: file.read_bytes() for file in app.iterdir()})

    def test_changed_entitlement_path_and_old_deployment_are_preserved(self):
        for setting in ["CODE_SIGN_ENTITLEMENTS = other.entitlements;\nIPHONEOS_DEPLOYMENT_TARGET = 15.0;",
                        "CODE_SIGN_ENTITLEMENTS = arkade_iOS/arkade_iOS.entitlements;\nIPHONEOS_DEPLOYMENT_TARGET = 14.0;"]:
            with self.subTest(setting=setting), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                app, project = self.fixture(root)
                pbx = project / "project.pbxproj"
                pbx.write_text(setting, encoding="utf-8")
                before = {file: file.read_bytes() for file in app.iterdir()}
                with self.assertRaises(ValueError):
                    host.prepare(root)
                self.assertEqual(pbx.read_text(encoding="utf-8"), setting)
                self.assertEqual(before, {file: file.read_bytes() for file in app.iterdir()})

    def test_check_reports_missing_metadata_without_writing(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app, _ = self.fixture(root)
            before = {file: file.read_bytes() for file in app.iterdir()}
            with self.assertRaisesRegex(ValueError, "needs preparation"):
                host.prepare(root, check=True)
            self.assertEqual(before, {file: file.read_bytes() for file in app.iterdir()})

    def test_missing_generated_entitlements_are_created(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app, _ = self.fixture(root)
            host.prepare(root)
            (app / "arkade_iOS.entitlements").unlink()
            info_before = (app / "Info.plist").read_bytes()
            with self.assertRaisesRegex(ValueError, "needs preparation"):
                host.prepare(root, check=True)
            self.assertFalse((app / "arkade_iOS.entitlements").exists())
            self.assertEqual((app / "Info.plist").read_bytes(), info_before)
            host.prepare(root)
            self.assertEqual(host.read_plist(app / "arkade_iOS.entitlements")[FORMATS], ["TAG"])
            host.prepare(root, check=True)

    def test_missing_nfc_metadata_fails_check_and_is_repaired(self):
        for name, key in [("Info.plist", "NFCReaderUsageDescription"), ("Info.plist", AIDS),
                          ("arkade_iOS.entitlements", FORMATS)]:
            with self.subTest(key=key), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                app, _ = self.fixture(root)
                host.prepare(root)
                path = app / name
                metadata = host.read_plist(path)
                self.assertTrue(metadata.pop(key))
                host.write_plist(path, metadata)
                before = path.read_bytes()
                with self.assertRaisesRegex(ValueError, "needs preparation"):
                    host.prepare(root, check=True)
                self.assertEqual(path.read_bytes(), before)
                host.prepare(root)
                host.prepare(root, check=True)
                self.assertTrue(host.read_plist(app / "Info.plist")["NFCReaderUsageDescription"].strip())
                self.assertEqual(host.read_plist(app / "Info.plist")[AIDS], ["5361746F43686970"])
                self.assertEqual(host.read_plist(app / "arkade_iOS.entitlements")[FORMATS], ["TAG"])

    def test_preserves_other_card_applications_and_declared_formats(self):
        info = host.read_plist(SOURCE / "Info.plist")
        existing = {"NFCReaderUsageDescription": "My reader", AIDS: ["A000000001"]}
        merged = host.merge_info(existing, info)
        self.assertEqual(merged[AIDS], ["A000000001", "5361746F43686970"])
        self.assertEqual(merged["NFCReaderUsageDescription"], "My reader")
        self.assertEqual(host.merge_info(merged, info), merged)
        entitlements = host.read_plist(SOURCE / "Entitlements.plist")
        combined = host.merge_entitlements({FORMATS: ["NDEF"]}, entitlements)
        self.assertEqual(combined[FORMATS], ["NDEF", "TAG"])
        with self.assertRaises(ValueError):
            host.merge_info({"NFCReaderUsageDescription": " "}, info)
        with self.assertRaises(ValueError):
            host.merge_info({AIDS: "invalid"}, info)
        with self.assertRaises(ValueError):
            host.merge_entitlements({FORMATS: "invalid"}, entitlements)

    def test_malformed_existing_arrays_are_refused(self):
        required_info = host.read_plist(SOURCE / "Info.plist")
        with self.assertRaisesRegex(ValueError, "Conflicting scene"):
            host.merge_info({"UIApplicationSceneManifest": {"custom": True}}, required_info)
        for value in ("invalid", [12]):
            with self.subTest(value=value), self.assertRaises(ValueError):
                host.merge_info({"CFBundleURLTypes": value}, required_info)
            entry = {"CFBundleURLName": required_info["CFBundleURLTypes"][0]["CFBundleURLName"],
                     "CFBundleURLSchemes": value}
            with self.subTest(schemes=value), self.assertRaises(ValueError):
                host.merge_info({"CFBundleURLTypes": [entry]}, required_info)


if __name__ == "__main__":
    unittest.main()
