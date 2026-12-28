#!/usr/bin/env python3
"""Restore a pinned debug key and verify the resulting downloadable APK."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile


SECRET = 'HAPI_ANDROID_DEBUG_KEYSTORE_BASE64'
PACKAGE = 'run.hapi.companion'
FINGERPRINT_FILE = Path(__file__).resolve().parents[1] / 'android-debug-certificate.sha256'
VERIFIER_SOURCE = Path(__file__).resolve().parents[2] / 'android/tools/HapiApkVerifier.java'


def run(command, data=None):
    result = subprocess.run(command, input=data, capture_output=True)
    if result.returncode:
        # OpenSSL can handle private-key material: never echo its captured output.
        program = Path(command[0]).name
        message = f'{program} validation failed (exit {result.returncode})'
        if program in ('java', 'javac', 'aapt2'):
            # These commands handle public APKs/verifier sources, never the keystore.
            detail = result.stderr.decode(errors='replace').strip()
            if detail:
                message += ': ' + detail[-3000:]
        raise ValueError(message)
    return result.stdout


def fingerprint():
    value = FINGERPRINT_FILE.read_text().strip().lower()
    if not re.fullmatch(r'[0-9a-f]{64}', value):
        raise ValueError('Invalid pinned certificate SHA-256')
    return value


def prepare(keystore):
    encoded = os.environ.pop(SECRET, '').strip()
    if not encoded:
        raise ValueError(f'Set the repository Actions secret {SECRET}; no temporary key will be generated')
    if len(encoded) > 2 * 1024 * 1024:
        raise ValueError('Signing keystore exceeds the size limit')
    try:
        data = base64.b64decode(''.join(encoded.split()), validate=True)
    except ValueError:
        raise ValueError(f'{SECRET} is not valid base64') from None
    if not data or len(data) > 1024 * 1024:
        raise ValueError('Invalid signing keystore size')

    expected = fingerprint()
    keystore.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, name = tempfile.mkstemp(prefix='.hapi-debug-', dir=keystore.parent)
    temporary = Path(name)
    try:
        # mkstemp creates a private (0600) file; replace only after validation.
        with os.fdopen(descriptor, 'wb') as output:
            output.write(data)
        pkcs12 = ['openssl', 'pkcs12', '-in', str(temporary), '-passin', 'pass:android']
        certificate = run(pkcs12 + ['-clcerts', '-nokeys'])
        private_key = run(pkcs12 + ['-nocerts', '-nodes'])
        for material in (certificate, private_key):
            aliases = re.findall(rb'friendlyName:\s*([^\r\n]+)', material)
            if [alias.strip().lower() for alias in aliases] != [b'androiddebugkey']:
                raise ValueError('The keystore must contain the standard androiddebugkey alias')
        der = run(['openssl', 'x509', '-outform', 'DER'], certificate)
        if hashlib.sha256(der).hexdigest() != expected:
            raise ValueError('The keystore certificate does not match the pinned SHA-256')
        public_key = run(['openssl', 'x509', '-pubkey', '-noout'], certificate)
        certificate_key = run(['openssl', 'pkey', '-pubin', '-outform', 'DER'], public_key)
        signing_key = run(['openssl', 'pkey', '-pubout', '-outform', 'DER'], private_key)
        if signing_key != certificate_key:
            raise ValueError('The signing key does not match its certificate')
        run(['openssl', 'x509', '-checkend', '86400', '-noout'], certificate)
        temporary.replace(keystore)
    finally:
        temporary.unlink(missing_ok=True)
    print(f'Fixed signing certificate verified: {expected}')


def build_tools():
    for variable in ('ANDROID_HOME', 'ANDROID_SDK_ROOT'):
        sdk = os.environ.get(variable)
        if not sdk:
            continue
        candidates = [
            path for path in (Path(sdk) / 'build-tools').glob('*')
            if re.fullmatch(r'\d+\.\d+\.\d+', path.name)
            and all((path / tool).is_file() for tool in ('lib/apksigner.jar', 'aapt2'))
        ]
        if candidates:
            return max(candidates, key=lambda path: tuple(map(int, path.name.split('.'))))
    raise ValueError('Android build-tools with lib/apksigner.jar and aapt2 are required on the CI runner')


def compile_verifier(output):
    binaries = build_tools()
    output.mkdir(parents=True, exist_ok=True)
    run(['javac', '--class-path', str(binaries / 'lib/apksigner.jar'), '-d', str(output), str(VERIFIER_SOURCE)])


def verify_http_hub_policy(manifest):
    """Check the packaged manifest, including overlays merged by Android."""
    attributes = {}
    for line in manifest.splitlines():
        match = re.match(
            r'\s*A: (?:android:|http://schemas\.android\.com/apk/res/android:)'
            r'(usesCleartextTraffic|networkSecurityConfig)(?:\(0x[0-9a-fA-F]+\))?=(.*)',
            line,
        )
        if match:
            attributes[match.group(1)] = match.group(2).strip()
    # On API 24+, a network security config takes precedence over the flag.
    # This fork intentionally uses the main manifest for every HTTP hub.
    if 'networkSecurityConfig' in attributes:
        raise ValueError('APK network security config overrides the fork HTTP hub policy')
    if not re.match(r'^(?:true|\(type 0x12\)0x(?:ffffffff|1))(?:\s|$)', attributes.get('usesCleartextTraffic', '')):
        raise ValueError('APK does not allow HTTP hubs through usesCleartextTraffic')


def verify(apk, version_code, source_sha, report, verifier_classes):
    if not 0 < version_code <= 2100000000:
        raise ValueError('Invalid APK version code')
    if not re.fullmatch(r'[0-9a-f]{40}', source_sha):
        raise ValueError('Invalid source commit SHA')
    expected = fingerprint()
    binaries = build_tools()
    classpath = os.pathsep.join((str(verifier_classes), str(binaries / 'lib/apksigner.jar')))
    run(['java', '--class-path', classpath, 'HapiApkVerifier', str(apk), expected])
    badging = run([str(binaries / 'aapt2'), 'dump', 'badging', str(apk)]).decode()
    package = re.search(r"^package: name='([^']+)' versionCode='(\d+)'", badging, re.MULTILINE)
    if not package or package.group(1) != PACKAGE or int(package.group(2)) != version_code:
        raise ValueError('APK package or version code differs from the expected update identity')
    manifest = run([str(binaries / 'aapt2'), 'dump', 'xmltree', '--file', 'AndroidManifest.xml', str(apk)]).decode()
    verify_http_hub_policy(manifest)
    report.write_text(json.dumps({
        'packageName': PACKAGE,
        'versionCode': version_code,
        'sourceSha': source_sha,
        'certificateSha256': expected,
        'apkSha256': hashlib.sha256(apk.read_bytes()).hexdigest(),
        'httpHubsAllowed': True,
    }, indent=2) + '\n')
    print(f'Verified {PACKAGE}, versionCode={version_code}, certificate={expected}, HTTP hubs allowed')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    restore = commands.add_parser('prepare')
    restore.add_argument('--keystore', type=Path, required=True)
    compiler = commands.add_parser('compile-verifier')
    compiler.add_argument('--output', type=Path, required=True)
    check = commands.add_parser('verify')
    check.add_argument('--apk', type=Path, required=True)
    check.add_argument('--version-code', type=int, required=True)
    check.add_argument('--source-sha', required=True)
    check.add_argument('--report', type=Path, required=True)
    check.add_argument('--verifier-classes', type=Path, required=True)
    args = parser.parse_args()
    try:
        if args.command == 'prepare':
            prepare(args.keystore)
        elif args.command == 'compile-verifier':
            compile_verifier(args.output)
        else:
            verify(args.apk, args.version_code, args.source_sha, args.report, args.verifier_classes)
    except (OSError, ValueError) as error:
        message = f'Android signing: {error}'
        if os.environ.get('GITHUB_ACTIONS') == 'true':
            escaped = message.replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')
            print('::error::' + escaped)
        else:
            print(message, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
