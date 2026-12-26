import hashlib
import importlib.util
import json
from pathlib import Path
import plistlib
import re
import struct
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile


spec = importlib.util.spec_from_file_location("native_artifacts", Path(__file__).with_name("native-artifacts.py"))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


def library(elf_class=2, machine=183, section_name=b".text"):
    header = struct.Struct("<16sHHIQQQIHHHHHH" if elf_class == 2 else "<16sHHIIIIIHHHHHH")
    section = struct.Struct("<IIQQQQIIQQ" if elf_class == 2 else "<IIIIIIIIII")
    ident = b"\x7fELF" + bytes((elf_class, 1, 1))
    strings = b"\0.shstrtab\0" + section_name + b"\0"
    return b"".join([
        header.pack(ident, 3, machine, 1, 0, 0, header.size, 0, header.size, 0, 0, section.size, 3, 1),
        bytes(section.size),
        section.pack(1, 3, 0, 0, header.size + section.size * 3, len(strings), 0, 0, 1, 0),
        section.pack(11, 1, 0, 0, 0, 0, 0, 0, 1, 0),
        strings,
    ])


class NativeArtifactsTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name) / "repo"
        self.root.mkdir()
        self.output = Path(self.temporary.name) / "artifacts"
        self.git = patch.object(collector.subprocess, "check_output", return_value="fixture-commit\n").start()
        self.addCleanup(patch.stopall)

    def file(self, path, content=b"fixture binary"):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(content)
        return file

    def bundle(self, path, macos=False):
        contents = path + "/Contents" if macos else path
        self.file(contents + "/Info.plist", plistlib.dumps({"CFBundleExecutable": "Arkade"}))
        self.file(contents + ("/MacOS" if macos else "") + "/Arkade")

    def archive(self, path, entries):
        file = self.file(path)
        with zipfile.ZipFile(file, "w") as archive:
            for name, data in entries.items():
                archive.writestr(name, data)
        return file

    def test_windows_requires_both_installers_and_rejects_ambiguous_or_empty_output(self):
        nsis = self.file("src-tauri/target/release/bundle/nsis/Arkade.exe")
        with self.assertRaisesRegex(ValueError, "msi"):
            collector.collect("windows", self.root, self.output)
        self.assertFalse(self.output.exists())
        msi = self.file("src-tauri/target/release/bundle/msi/Arkade.msi", b"")
        with self.assertRaisesRegex(ValueError, "empty"):
            collector.collect("windows", self.root, self.output)
        msi.write_bytes(b"fixture installer")
        extra = self.file("src-tauri/target/release/bundle/nsis/stale.exe")
        with self.assertRaisesRegex(ValueError, "found 2"):
            collector.collect("windows", self.root, self.output)
        extra.unlink()
        collector.collect("windows", self.root, self.output)
        self.assertEqual((self.output / nsis.name).read_bytes(), nsis.read_bytes())
        self.assertEqual((self.output / msi.name).read_bytes(), msi.read_bytes())

    def test_linux_does_not_accept_deb_without_appimage_and_archives_the_image(self):
        self.file("src-tauri/target/release/bundle/deb/Arkade.deb")
        with self.assertRaisesRegex(ValueError, "AppImage"):
            collector.collect("linux", self.root, self.output)
        image = self.file("src-tauri/target/release/bundle/appimage/Arkade.AppImage")
        collector.collect("linux", self.root, self.output)
        with tarfile.open(self.output / "Arkade.AppImage.tar.gz") as archive:
            self.assertEqual(archive.extractfile("Arkade.AppImage").read(), image.read_bytes())

    def test_macos_requires_dmg_and_an_executable_app_then_archives_the_bundle(self):
        path = "src-tauri/target/release/bundle/macos/Arkade.app"
        self.bundle(path, macos=True)
        with self.assertRaisesRegex(ValueError, "dmg"):
            collector.collect("macos", self.root, self.output)
        self.file("src-tauri/target/release/bundle/dmg/Arkade.dmg")
        binary = self.root / path / "Contents/MacOS/Arkade"
        binary.write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "executable"):
            collector.collect("macos", self.root, self.output)
        binary.write_bytes(b"fixture executable")
        collector.collect("macos", self.root, self.output)
        with tarfile.open(self.output / "Arkade.app.tar.gz") as archive:
            self.assertEqual(archive.extractfile("Arkade.app/Contents/MacOS/Arkade").read(), b"fixture executable")

    def test_android_requires_all_four_native_abis(self):
        path = "src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk"
        entries = {f"lib/{abi}/libarkade_native_lib.so": b"fixture library" for abi in collector.ANDROID_ABIS}
        incomplete = dict(entries)
        incomplete.pop("lib/x86/libarkade_native_lib.so")
        self.archive(path, incomplete)
        with self.assertRaisesRegex(ValueError, "x86"):
            collector.collect("android", self.root, self.output)
        self.archive(path, entries)
        collector.collect("android", self.root, self.output)
        self.assertTrue((self.output / "Arkade-android-universal-debug.apk").is_file())

    def test_android_release_preserves_each_unsigned_apk_and_identifies_its_abi(self):
        for target, flavor, abi, elf_class, machine in (
            ("arm64", "arm64", "arm64-v8a", 2, 183),
            ("armv7", "arm", "armeabi-v7a", 1, 40),
            ("i686", "x86", "x86", 1, 3),
            ("x86_64", "x86_64", "x86_64", 2, 62),
        ):
            with self.subTest(target=target), patch.dict(collector.os.environ, {"ARKADE_SOURCE_SHA": "pr-head"}):
                path = f"src-tauri/gen/android/app/build/outputs/apk/{flavor}/release/app-{flavor}-release-unsigned.apk"
                apk = self.archive(path, {f"lib/{abi}/libarkade_native_lib.so": library(elf_class, machine)})
                output = self.output / target
                collector.collect("android-abi/" + target, self.root, output)
                name = f"Arkade-android-{target}-release-unsigned.apk"
                self.assertEqual((output / name).read_bytes(), apk.read_bytes())
                info = json.loads((output / "SOURCE.json").read_text())
                self.assertEqual((info["kind"], info["abi"], info["head"]), ("android", abi, "pr-head"))
                self.assertIn(f"{hashlib.sha256(apk.read_bytes()).hexdigest()}  {name}", (output / "SHA256SUMS").read_text())

    def test_android_release_requires_one_unsigned_package(self):
        path = "src-tauri/gen/android/app/build/outputs/apk/arm64/release/app-arm64-release"
        self.archive(path + ".apk", {})
        with self.assertRaisesRegex(ValueError, "unsigned"):
            collector.collect("android-abi/arm64", self.root, self.output)
        self.archive(path + "-unsigned.apk", {})
        with self.assertRaisesRegex(ValueError, "Expected one"):
            collector.collect("android-abi/arm64", self.root, self.output)
        self.assertFalse(self.output.exists())

    def test_android_release_rejects_wrong_or_missing_libraries_and_debug_symbols(self):
        path = "src-tauri/gen/android/app/build/outputs/apk/arm64/release/app-arm64-release-unsigned.apk"
        member = "lib/arm64-v8a/libarkade_native_lib.so"
        for entries, error in (
            ({"classes.dex": b"dex"}, "wallet library"),
            ({member: library(), "lib/x86/libother.so": library(1, 3)}, "unexpected"),
            ({member: library(machine=62)}, "ABI"),
            ({member: library(1)}, "ELF"),
            ({member: b"\x7fELF"}, "ELF"),
            ({member: library()[:65]}, "section table"),
            ({member: library()[:-1]}, "section names"),
            ({member: library(section_name=b".debug_info")}, "debug symbols"),
            ({member: library(), "lib/arm64-v8a/libother.so": library(section_name=b".symtab")}, "debug symbols"),
        ):
            with self.subTest(error=error):
                self.archive(path, entries)
                with self.assertRaisesRegex(ValueError, error):
                    collector.collect("android-abi/arm64", self.root, self.output)
                self.assertFalse(self.output.exists())

    def test_android_workflow_maps_release_targets_and_checks_both_plugins_before_upload(self):
        workflow = Path(__file__).parents[1].joinpath(".github/workflows/native-platforms.yml").read_text()
        android = workflow.split("\n  android:\n")[1].split("\n  ios:\n")[0]
        rows = re.findall(r"- abi: (.+)\n +target: (.+)\n +rust_target: (.+)", android)
        self.assertEqual(rows[1:], [
            ("arm64", "aarch64", "aarch64-linux-android"),
            ("armv7", "armv7", "armv7-linux-androideabi"),
            ("i686", "i686", "i686-linux-android"),
            ("x86_64", "x86_64", "x86_64-linux-android"),
        ])
        self.assertEqual(rows[0], ("universal-debug", *(" ".join(row[i] for row in rows[1:]) for i in (1, 2))))
        self.assertIn("--split-per-abi --ci --target ${{ matrix.target }} -- --locked", android)
        self.assertIn("path: native-artifacts/${{ env.ANDROID_PACKAGE }}/", android)
        self.assertIn("if: env.PUBLISH_PACKAGES == 'true'", android)
        for plugin in ("wallet/WalletPlugin", "smartcard/SmartcardPlugin"):
            self.assertLess(android.index(f"Lio/arkade/{plugin};"), android.index("actions/upload-artifact"))

    def test_ios_simulator_rejects_ambiguous_architectures(self):
        self.bundle("src-tauri/gen/apple/build/arm64-sim/Arkade.app")
        other = "src-tauri/gen/apple/build/x86_64/Arkade.app"
        self.bundle(other)
        with self.assertRaisesRegex(ValueError, "one simulator"):
            collector.collect("ios-simulator", self.root, self.output)

    def test_ios_simulator_packages_the_actual_application(self):
        self.bundle("src-tauri/gen/apple/build/arm64-sim/Arkade.app")
        collector.collect("ios-simulator", self.root, self.output)
        with tarfile.open(self.output / "Arkade-ios-simulator.app.tar.gz") as archive:
            self.assertEqual(archive.extractfile("Arkade.app/Arkade").read(), b"fixture binary")

    def test_unsigned_ipa_requires_one_application_and_its_declared_executable(self):
        path = "src-tauri/gen/apple/build/arm64/Arkade.ipa"
        entries = {"Payload/Arkade.app/Info.plist": plistlib.dumps({"CFBundleExecutable": "Arkade"})}
        self.archive(path, entries)
        with self.assertRaisesRegex(ValueError, "executable"):
            collector.collect("ios-device", self.root, self.output)
        entries["Payload/Arkade.app/Arkade"] = b"fixture device executable"
        self.archive(path, entries)
        collector.collect("ios-device", self.root, self.output)
        self.assertTrue((self.output / "Arkade-ios-device-unsigned.ipa").is_file())

    def test_manifests_cover_only_packages_and_source_metadata(self):
        self.file("src-tauri/target/release/bundle/nsis/Arkade.exe")
        self.file("src-tauri/target/release/bundle/msi/Arkade.msi")
        self.file("debug.keystore", b"never collect")
        with patch.dict(collector.os.environ, {"GITHUB_RUN_ID": "42", "GITHUB_REF": "refs/pull/7/merge", "ARKADE_SOURCE_SHA": "branch-commit", "UNRELATED_SECRET": "never collect"}, clear=True):
            collector.collect("windows", self.root, self.output)
        metadata = json.loads((self.output / "SOURCE.json").read_text())
        self.assertEqual(metadata, {"kind": "windows", "commit": "fixture-commit", "head": "branch-commit", "run_id": "42", "ref": "refs/pull/7/merge"})
        listed = {}
        for line in (self.output / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split("  ", 1)
            listed[name] = digest
            self.assertEqual(digest, hashlib.sha256((self.output / name).read_bytes()).hexdigest())
        self.assertEqual(set(listed), {"Arkade.exe", "Arkade.msi", "SOURCE.json"})
        self.assertFalse((self.output / "debug.keystore").exists())

    def test_existing_destination_is_not_overwritten(self):
        self.file("src-tauri/target/release/bundle/nsis/Arkade.exe")
        self.file("src-tauri/target/release/bundle/msi/Arkade.msi")
        self.output.mkdir()
        old = self.output / "keep.txt"
        old.write_text("existing data")
        with self.assertRaisesRegex(ValueError, "destination must be empty"):
            collector.collect("windows", self.root, self.output)
        self.assertEqual(old.read_text(), "existing data")


if __name__ == "__main__":
    unittest.main()
