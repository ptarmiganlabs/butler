/**
 * How the macOS release is signed, in ci.yaml's four jobs: their wiring, and the
 * steps' own shell, cut out of ci.yaml and run against stand-ins for Apple's
 * tools.
 *
 *   npm run test:release-kit
 *
 * No job both runs repository code and holds a signing credential
 * (plabs-house-rules, rules/ci/public-repositories.md), so what signs the binary
 * is written out in the workflow. For real it runs only in a release, or a
 * rehearsal, holding the Developer ID, so without this a fault in its refusals or
 * its teardown would be found there, or not at all.
 *
 * Nothing here reaches the real security: each of Apple's tools has a stand-in
 * first on PATH, a step that calls one by its full path is refused, and HOME is a
 * folder of the test's own. What the stand-ins cannot show is that Apple accepts
 * the result. A release or a rehearsal does:
 *
 *   gh workflow run ci.yaml --ref master -f rehearse_signing=true
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

const WORKFLOWS = fileURLToPath(new URL('../../.github/workflows', import.meta.url));
/** What the release jobs' `shell: bash` is on macos-15, where it is bash 3.2. */
const BASH = '/bin/bash';
const skip = process.platform === 'win32' ? 'the steps are bash, and run on a Mac' : false;

/** @param {string} name */
const workflow = (name) => /** @type {any} */ (load(readFileSync(path.join(WORKFLOWS, name), 'utf8')));
const ci = workflow('ci.yaml');
const BUILD = 'build-macos-arm64';
const SIGN = 'sign-macos-arm64';
const PACKAGE = 'package-macos-arm64';
const PUBLISH = 'publish-macos-arm64';

/** @param {string | Buffer} content */
const sha256 = (content) => createHash('sha256').update(content).digest('hex');
/**
 * Whether part of a workflow can read an Apple secret: by its name, by an index,
 * with all the others at once, or because it inherits them.
 *
 * @param {any} part  a workflow without its jobs, a job or a step
 */
const readsAppleSecrets = (part) =>
    part?.secrets === 'inherit' ||
    (JSON.stringify(part ?? null).match(/\$\{\{.*?\}\}/g) ?? []).some((text) => /\bsecrets\b(?!\.(?!PROD_MACOS_)\w)/i.test(text));
/**
 * A job names its environment outright, or in an object.
 *
 * @param {any} job
 */
const environmentOf = ({ environment }) => (environment?.name ?? environment)?.toLowerCase();
const files = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name));
/** @param {string} id @param {string} name */
const step = (id, name) => {
    const found = ci.jobs[id].steps.find((/** @type {any} */ s) => s.name === name);
    assert.ok(found, `${id} has no step called "${name}"`);
    return found;
};

describe('the macOS release jobs', () => {
    const [build, sign, pack, publish] = [BUILD, SIGN, PACKAGE, PUBLISH].map((id) => ci.jobs[id]);

    it('replace release-macos-arm64, on GitHub-hosted runners all four', () => {
        assert.equal(ci.jobs['release-macos-arm64'], undefined);
        assert.deepEqual(
            [build, sign, pack, publish].map((job) => job['runs-on']),
            ['macos-15', 'macos-15', 'macos-15', 'ubuntu-latest'],
        );
    });

    it('read no job that they do not wait for, and nor does any other', () => {
        for (const file of files) {
            for (const [id, job] of Object.entries(workflow(file).jobs ?? {})) {
                const waitsFor = [job.needs ?? []].flat();
                const reads = [...JSON.stringify(job).matchAll(/\bneeds\.([\w-]+)/g)].map(([, read]) => read);
                // GitHub says nothing about a job that is missing from needs. It reads as empty.
                assert.deepEqual([file, id, reads.filter((read) => !waitsFor.includes(read))], [file, id, []]);
            }
        }
    });

    it('build from the commit and its lockfile, and from nothing an earlier run left', () => {
        /** @param {string} action */
        const options = (action) => build.steps.find((/** @type {any} */ s) => s.uses?.startsWith(`actions/${action}@`)).with;
        // A release builds the released commit, and a rehearsal the one it was started on.
        assert.deepEqual(options('checkout'), {
            ref: "${{ needs.release-please.outputs.releases_created == 'true' && needs.release-please.outputs.release_sha || github.sha }}",
            'persist-credentials': false,
        });
        assert.deepEqual(options('setup-node'), { 'node-version': 24, 'check-latest': true });
        assert.equal(step(BUILD, 'Install dependencies').run, 'npm ci --ignore-scripts');

        const check = step(BUILD, 'Verify the checkout is the version being released');
        assert.equal(check.if, "needs.release-please.outputs.releases_created == 'true'");
        assert.deepEqual(check.env, { RELEASE_VERSION: '${{ needs.release-please.outputs.release_version }}' });
    });

    it('end in the end, and at an upload that finds nothing', () => {
        for (const id of [BUILD, SIGN, PACKAGE, PUBLISH]) {
            const { steps, 'timeout-minutes': minutes } = ci.jobs[id];
            const uploads = steps.filter((/** @type {any} */ s) => s.uses?.startsWith('actions/upload-artifact@'));
            assert.ok(minutes > 0, `${id} has no timeout`);
            for (const { name, with: options } of uploads) assert.deepEqual([name, options['if-no-files-found']], [name, 'error']);
        }
    });

    it('stop at a command that fails inside a pipe, where they sign and package', () => {
        // Naming bash is what adds pipefail.
        const bash = { run: { shell: 'bash' } };
        assert.deepEqual([sign.defaults, pack.defaults], [bash, bash]);
    });

    it('sign, package and publish in these steps and no others', () => {
        /** @param {any} job */
        const steps = (job) => job.steps.map((/** @type {any} */ s) => [s.name, s.uses?.split('@')[0]]);
        assert.deepEqual(steps(sign), [
            ['Download the unsigned binary', 'actions/download-artifact'],
            [`Verify the binary is the one ${BUILD} made`, undefined],
            ['Sign with the Developer ID', undefined],
            ['Verify the signature', undefined],
            ['Notarize', undefined],
            ['Upload the signed binary', 'actions/upload-artifact'],
        ]);
        assert.deepEqual(steps(pack), [
            ['Download the files that ship beside the binary', 'actions/download-artifact'],
            ['Download the signed binary', 'actions/download-artifact'],
            ['Zip them', undefined],
            ['Upload the zip', 'actions/upload-artifact'],
            ['Run the signed binary, out of the zip', undefined],
        ]);
        assert.deepEqual(steps(publish), [
            ['Download the zip', 'actions/download-artifact'],
            ['Verify the zip holds the binary that was signed', undefined],
            ['Attach to the release', 'ncipollo/release-action'],
        ]);
    });

    it('run nothing from the repository where the binary is signed', () => {
        const code = sign.steps
            .map((/** @type {any} */ s) => s.run ?? '')
            .join('\n')
            .replace(/^\s*#.*$/gm, '');
        assert.doesNotMatch(code, /\bnpm\b|\bnpx\b|\bnode\b|\bscripts\//);
    });

    it('give each Apple secret to the one step that uses it, and to nothing else in any workflow', () => {
        const holding = [];
        for (const file of files) {
            const { jobs = {}, ...rest } = workflow(file);
            if (readsAppleSecrets(rest)) holding.push([`${file} (outside its jobs)`]);
            for (const [name, { steps = [], ...job }] of Object.entries(jobs)) {
                if (readsAppleSecrets(job) || job.secrets) holding.push([`${file} ${name} (the job)`]);
                for (const s of steps) if (readsAppleSecrets(s)) holding.push([`${file} ${name}: ${s.name}`, s.env]);
            }
        }
        assert.deepEqual(holding, [
            [
                `ci.yaml ${SIGN}: Sign with the Developer ID`,
                {
                    MACOS_CERTIFICATE: '${{ secrets.PROD_MACOS_CERTIFICATE_BASE64_CODESIGN }}',
                    MACOS_CERTIFICATE_PWD: '${{ secrets.PROD_MACOS_CERTIFICATE_CODESIGN_PWD }}',
                },
            ],
            [
                `ci.yaml ${SIGN}: Notarize`,
                {
                    NOTARY_APPLE_ID: '${{ secrets.PROD_MACOS_NOTARIZATION_APPLE_ID }}',
                    NOTARY_TEAM_ID: '${{ secrets.PROD_MACOS_NOTARIZATION_TEAM_ID }}',
                    NOTARY_PWD: '${{ secrets.PROD_MACOS_NOTARIZATION_PWD }}',
                },
            ],
        ]);
    });

    it('sign in the master-only environment, with no cache and no permission in the repository', () => {
        const holders = files
            .flatMap((file) => Object.entries(workflow(file).jobs ?? {}).map(([id, job]) => ({ name: `${file} ${id}`, job })))
            .filter(({ job }) => environmentOf(job) === 'release-signing');
        assert.deepEqual(holders.map(({ name, job }) => [name, job['cache-mode']]).sort(), [
            [`ci.yaml ${SIGN}`, 'none'],
            ['ci.yaml sign-win64', 'none'],
        ]);
        assert.deepEqual(sign.permissions, {});
        assert.ok(sign['timeout-minutes'] > 30, 'the job ends before the thirty minutes Apple gets');
        assert.deepEqual([build.permissions, pack.permissions, publish.permissions], [{ contents: 'read' }, {}, { contents: 'write' }]);
    });

    it('hand the binary from job to job, and the files that ship beside it past the signing job', () => {
        /** @param {any} job @param {string} action */
        const artifacts = (job, action) =>
            job.steps
                .filter((/** @type {any} */ s) => s.uses?.startsWith(`actions/${action}-artifact@`))
                .map((/** @type {any} */ s) => [s.with.name, s.with.path].filter(Boolean));
        assert.deepEqual(artifacts(build, 'upload'), [
            ['macos-arm64-unsigned', 'butler'],
            ['macos-arm64-extras', 'macos-arm64-extras/'],
        ]);
        assert.deepEqual(artifacts(sign, 'download'), [['macos-arm64-unsigned', 'to-sign']]);
        assert.deepEqual(artifacts(sign, 'upload'), [['macos-arm64-signed', 'to-sign/${{ env.BINARY }}']]);
        assert.deepEqual(artifacts(pack, 'download'), [
            ['macos-arm64-extras', 'package'],
            ['macos-arm64-signed', 'package'],
        ]);
        assert.deepEqual(artifacts(pack, 'upload'), [['${{ env.ZIP_NAME }}', '${{ env.ZIP_NAME }}']]);
        assert.deepEqual(artifacts(publish, 'download'), [['${{ env.ZIP_NAME }}']]);
    });

    it('check at each step that the binary is the one the job before it reported', () => {
        assert.deepEqual(build.outputs, { unsigned_sha256: '${{ steps.build.outputs.sha256 }}' });
        const built = step(BUILD, 'Build the binary, not yet signed');
        assert.equal(built.id, 'build');
        assert.ok(
            built.run.includes(`sha256=$(shasum -a 256 butler | cut -d ' ' -f 1)\necho "sha256=$sha256" >> "$GITHUB_OUTPUT"\n`),
            built.run,
        );
        assert.deepEqual(step(SIGN, `Verify the binary is the one ${BUILD} made`).env, {
            BUILT: `\${{ needs.${BUILD}.outputs.unsigned_sha256 }}`,
        });

        assert.deepEqual(sign.outputs, { signed_sha256: '${{ steps.notarize.outputs.sha256 }}' });
        assert.equal(step(SIGN, 'Notarize').id, 'notarize');
        for (const [id, name] of [
            [PACKAGE, 'Run the signed binary, out of the zip'],
            [PUBLISH, 'Verify the zip holds the binary that was signed'],
        ]) {
            assert.deepEqual(step(id, name).env, { SIGNED: `\${{ needs.${SIGN}.outputs.signed_sha256 }}` });
        }
    });

    it('skip no step, and stop at one that fails', () => {
        for (const { steps, ...job } of [sign, pack, publish]) {
            assert.equal(job['continue-on-error'], undefined);
            for (const s of steps) assert.deepEqual([s.name, s.if, s['continue-on-error']], [s.name, undefined, undefined]);
        }
    });

    it('rehearse signing without publishing anything', () => {
        assert.equal(ci.on.workflow_dispatch.inputs.rehearse_signing.type, 'boolean');
        assert.equal(
            build.if.replace(/\s+/g, ' '),
            "needs.release-please.outputs.releases_created == 'true' || (github.event_name == 'workflow_dispatch' && inputs.rehearse_signing)",
        );
        assert.equal(sign.if, `\${{ !cancelled() && needs.${BUILD}.result == 'success' }}`);
        assert.equal(pack.if, `\${{ !cancelled() && needs.${SIGN}.result == 'success' }}`);
        assert.equal(
            publish.if,
            `!cancelled() && needs.release-please.outputs.releases_created == 'true' && needs.${PACKAGE}.result == 'success'`,
        );
    });

    it('attach the zip of the version released, and change nothing else in the release', () => {
        const version = 'needs.release-please.outputs.release_version';
        assert.deepEqual(pack.env, {
            BINARY: 'butler',
            ZIP_NAME: `butler-\${{ ${version} || format('rehearsal-{0}', github.sha) }}-macos-arm64.zip`,
        });
        assert.deepEqual(publish.env, { ZIP_NAME: `butler-\${{ ${version} }}-macos-arm64.zip` });
        // The other platforms' zips and the text of the release stay as they are, and so does a
        // release that is already published when this runs again.
        assert.deepEqual(step(PUBLISH, 'Attach to the release').with, {
            allowUpdates: true,
            omitBodyDuringUpdate: true,
            omitNameDuringUpdate: true,
            draft: true,
            omitDraftDuringUpdate: true,
            artifactContentType: 'raw',
            tag: '${{ needs.release-please.outputs.release_tag_name }}',
            artifacts: './${{ env.ZIP_NAME }}',
            token: '${{ github.token }}',
        });
    });
});

/** The binary to sign. It says so when it runs, which no step of the signing job may make it do. */
const UNSIGNED = '#!/bin/bash\necho "the binary ran" >> "$CALLS"\n';
const CERTIFICATE_PASSWORD = 'certificate-password';
const APP_PASSWORD = 'app-password';

/**
 * A folder laid out as the signing job has it, and what to run its steps with.
 *
 * @param {import('node:test').TestContext} t
 */
function bench(t) {
    const dir = mkdtempSync(path.join(tmpdir(), 'butler-macos-signing-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of ['bin', 'temp', 'to-sign']) mkdirSync(path.join(dir, name));
    writeFileSync(path.join(dir, 'to-sign', 'butler'), UNSIGNED, { mode: 0o755 });
    for (const name of ['output', 'summary', 'calls']) writeFileSync(path.join(dir, name), '');

    return {
        dir,
        /** @param {string} name */
        read: (name) => readFileSync(path.join(dir, name), 'utf8'),

        /**
         * Puts a command first on PATH that records how it was called, and then
         * does what `body`, in shell, says.
         *
         * @param {string} name
         * @param {string} [body]
         */
        standIn(name, body = ':') {
            const file = path.join(dir, 'bin', name);
            writeFileSync(file, `#!/bin/bash\necho "${name} $*" >> "$CALLS"\n${body}\n`);
            chmodSync(file, 0o755);
        },

        /**
         * Runs a step's shell as the runner does: with pipefail where the step or
         * its job names bash as the shell, and without it where neither does.
         *
         * @param {string} id    the job
         * @param {string} name  the step
         * @param {Record<string, string>} [env]
         * @param {(script: string) => string} [edit]  changes the script before it runs
         * @returns {{ status: number | null, output: string, calls: string[] }}
         */
        run(id, name, env = {}, edit = (script) => script) {
            const script = edit(step(id, name).run);
            assert.doesNotMatch(script, /\/(security|xcrun|ditto|plutil)\b/, "calls one of Apple's tools past its stand-in");
            writeFileSync(path.join(dir, 'step.sh'), script);
            const shell = step(id, name).shell ?? ci.jobs[id].defaults?.run?.shell;
            const flags = shell === 'bash' ? ['--noprofile', '--norc', '-eo', 'pipefail'] : ['-e'];
            const { status, stdout, stderr } = spawnSync(BASH, [...flags, path.join(dir, 'step.sh')], {
                cwd: dir,
                encoding: 'utf8',
                env: {
                    PATH: [path.join(dir, 'bin'), process.env.PATH].join(path.delimiter),
                    HOME: dir,
                    TMPDIR: path.join(dir, 'temp'),
                    RUNNER_TEMP: path.join(dir, 'temp'),
                    GITHUB_OUTPUT: path.join(dir, 'output'),
                    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
                    CALLS: path.join(dir, 'calls'),
                    BINARY: ci.jobs[id].env?.BINARY ?? '',
                    ...env,
                },
            });
            const output = stdout + stderr;
            const calls = this.read('calls').split('\n').filter(Boolean);
            assert.ok(!calls.includes('the binary ran'), 'the binary was run before it was signed');
            for (const password of [CERTIFICATE_PASSWORD, APP_PASSWORD]) assert.ok(!output.includes(password), 'a password is in the log');
            return { status, output, calls };
        },
    };
}

describe("the macOS signing steps, against stand-ins for Apple's tools", { skip }, () => {
    describe('building', () => {
        /**
         * Runs the build step around a stand-in for the script it runs.
         *
         * @param {import('node:test').TestContext} t
         * @param {string} script  what the stand-in does, in shell
         */
        function build(t, script) {
            const b = bench(t);
            mkdirSync(path.join(b.dir, 'scripts'));
            writeFileSync(path.join(b.dir, 'scripts', 'release-macos.sh'), script);
            return { ...b.run(BUILD, 'Build the binary, not yet signed'), read: b.read };
        }

        it('reports the hash of the binary that the script built', (t) => {
            const { status, output, read } = build(t, "printf 'built' > butler");
            assert.equal(status, 0, output);
            assert.equal(read('output'), `sha256=${sha256('built')}\n`);
        });

        for (const [what, script] of [
            ['fails', "printf 'built' > butler; exit 3"],
            ['leaves no binary', ''],
        ]) {
            it(`stops when the script ${what}`, (t) => {
                const { status, output, read } = build(t, script);
                assert.notEqual(status, 0, output);
                assert.equal(read('output'), '');
            });
        }

        it('builds the version being released, and refuses any other', (t) => {
            /** @param {string} version  the one in package.json */
            const check = (version) => {
                const b = bench(t);
                writeFileSync(path.join(b.dir, 'package.json'), JSON.stringify({ version }));
                return b.run(BUILD, 'Verify the checkout is the version being released', { RELEASE_VERSION: '1.2.3' });
            };
            assert.equal(check('1.2.3').status, 0);
            const refused = check('1.2.4');
            assert.equal(refused.status, 1);
            assert.match(refused.output, /Refusing to build/);
        });
    });

    it('sign nothing but the binary the build job reported', (t) => {
        /** @param {string} built  the hash the build job reported */
        const check = (built) => bench(t).run(SIGN, `Verify the binary is the one ${BUILD} made`, { BUILT: built });
        assert.equal(check(sha256(UNSIGNED)).status, 0);

        for (const built of [sha256('another'), '']) {
            const refused = check(built);
            assert.equal(refused.status, 1);
            assert.match(refused.output, /Refusing to sign/);
        }
    });

    describe('Sign with the Developer ID', () => {
        const IDENTITY = 'A'.repeat(40);
        const CERTIFICATE = 'the certificate';
        const APPLE_CA = 'what the stand-in for curl downloads';
        const HELD = `  1) ${IDENTITY} "Developer ID Application: Somebody (8DSHWRDQ8C)"\n     1 valid identities found\n`;

        /**
         * Runs the step. The hashes it expects Apple's certificates to have are
         * replaced by that of what the stand-in downloads, unless `realPins`.
         *
         * @param {import('node:test').TestContext} t
         * @param {object} [options]
         * @param {string} [options.identities]        what the keychain says it holds
         * @param {number} [options.codesignFailures]  how many times codesign fails first
         * @param {boolean} [options.realPins]         leave the hashes as they are
         * @param {number} [options.searchListStatus]  what reading the search list exits with
         */
        function sign(t, { identities = HELD, codesignFailures = 0, realPins = false, searchListStatus = 0 } = {}) {
            const b = bench(t);
            // Keep what the step hands over: the .p12, and the entitlements codesign gets.
            b.standIn(
                'security',
                `case "$1" in
                    import) [[ "$2" != *.p12 ]] || cp "$2" "$KEPT/certificate.p12" ;;
                    list-keychains) [[ "$*" == *-s* ]] || { echo '    "/a/login.keychain-db"'; exit "$SEARCH_LIST_STATUS"; } ;;
                    find-identity) [[ "$*" == *' -v '* ]] && printf '%s' "$IDENTITIES" || echo 'one that has expired' ;;
                esac`,
            );
            b.standIn(
                'codesign',
                `while [[ $# -gt 0 ]]; do
                    if [[ "$1" == --entitlements ]]; then
                        cp "$2" "$KEPT/entitlements.plist"
                        [[ ! -e "$(dirname "$2")/certificate.p12" ]] || echo 'the .p12 is still there' >> "$CALLS"
                    fi
                    shift
                done
                [[ $(grep -c '^codesign ' "$CALLS") -gt "$CODESIGN_FAILURES" ]]`,
            );
            b.standIn(
                'curl',
                `while [[ $# -gt 0 ]]; do
                    [[ "$1" != -o ]] || printf '%s' '${APPLE_CA}' > "$2"
                    shift
                done`,
            );
            b.standIn('sleep');
            const result = b.run(
                SIGN,
                'Sign with the Developer ID',
                {
                    KEPT: b.dir,
                    IDENTITIES: identities,
                    CODESIGN_FAILURES: String(codesignFailures),
                    SEARCH_LIST_STATUS: String(searchListStatus),
                    MACOS_CERTIFICATE: Buffer.from(CERTIFICATE).toString('base64'),
                    MACOS_CERTIFICATE_PWD: CERTIFICATE_PASSWORD,
                },
                (script) => (realPins ? script : script.replace(/^[0-9a-f]{64}(?= https:)/gm, sha256(APPLE_CA))),
            );
            // Whatever happened, the keychain went last and nothing is left of it.
            assert.match(result.calls.at(-1) ?? '', /^security delete-keychain /, result.output);
            assert.deepEqual(readdirSync(path.join(b.dir, 'temp')), []);
            return { ...result, read: b.read, codesigned: result.calls.filter((call) => call.startsWith('codesign ')) };
        }

        it('makes a keychain of its own, signs with what is in it, and deletes it', (t) => {
            const { status, output, calls, read } = sign(t);
            assert.equal(status, 0, output);
            const keychain = '<work>/signing.keychain-db';
            const download = 'curl -fsSL --proto =https --retry 3 -o <work>/apple-ca.cer https://www.apple.com';
            assert.deepEqual(
                calls.map((call) => call.replace(/\S+\/signing\.\w{6}(?=\/)/g, '<work>').replace(/\b[0-9a-f]{48}\b/g, '<its password>')),
                [
                    `security create-keychain -p <its password> ${keychain}`,
                    `security set-keychain-settings -t 3600 ${keychain}`,
                    `security unlock-keychain -p <its password> ${keychain}`,
                    `${download}/certificateauthority/DeveloperIDG2CA.cer`,
                    `security import <work>/apple-ca.cer -k ${keychain}`,
                    `${download}/appleca/AppleIncRootCertificate.cer`,
                    `security import <work>/apple-ca.cer -k ${keychain}`,
                    // Nothing but codesign may use the key, and nothing may export it.
                    `security import <work>/certificate.p12 -k ${keychain} -P ${CERTIFICATE_PASSWORD} -T /usr/bin/codesign -x`,
                    `security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k <its password> ${keychain}`,
                    // The keychains that were on the search list stay there.
                    'security list-keychains -d user',
                    `security list-keychains -d user -s ${keychain} /a/login.keychain-db`,
                    `security find-identity -v -p codesigning ${keychain}`,
                    // The name macOS knows the binary by, and what notarization requires.
                    `codesign --force --sign ${IDENTITY} --keychain ${keychain} --identifier butler --options runtime --timestamp --entitlements <work>/entitlements.plist to-sign/butler`,
                    `security delete-keychain ${keychain}`,
                ],
            );
            assert.equal(read('certificate.p12'), CERTIFICATE);
        });

        it('stops when the search list cannot be read, which only pipefail notices', (t) => {
            const { status, codesigned } = sign(t, { searchListStatus: 1 });
            assert.equal(status, 1);
            assert.deepEqual(codesigned, []);
        });

        it('gives the binary these entitlements, in a file with no comment in it', (t) => {
            // The whole file, so no comment either: codesign's parser refuses some that plutil takes.
            assert.deepEqual(sign(t).read('entitlements.plist').split('\n'), [
                '<?xml version="1.0" encoding="UTF-8"?>',
                '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
                '<plist version="1.0">',
                '<dict>',
                '    <key>com.apple.security.cs.allow-jit</key><true/>',
                '    <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>',
                '    <key>com.apple.security.cs.disable-executable-page-protection</key><true/>',
                '    <key>com.apple.security.cs.allow-dyld-environment-variables</key><true/>',
                '    <key>com.apple.security.cs.disable-library-validation</key><true/>',
                '    <key>com.apple.security.get-task-allow</key><true/>',
                '</dict>',
                '</plist>',
                '',
            ]);
        });

        it('tries again when the timestamp server does not answer, three times in all', (t) => {
            const third = sign(t, { codesignFailures: 2 });
            assert.equal(third.status, 0, third.output);
            assert.deepEqual(
                third.calls.filter((call) => /^(codesign|sleep) /.test(call)).map((call) => call.replace(/^codesign .*/, 'codesign')),
                ['codesign', 'sleep 5', 'codesign', 'sleep 5', 'codesign'],
            );

            const never = sign(t, { codesignFailures: 3 });
            assert.equal(never.status, 1);
            assert.match(never.output, /codesign failed three times/);
            assert.equal(never.codesigned.length, 3);
        });

        it('refuses a certificate with no valid identity, and shows what it holds', (t) => {
            const { status, output, codesigned } = sign(t, { identities: '     0 valid identities found\n' });
            assert.equal(status, 1);
            assert.match(output, /no valid code-signing identity/);
            assert.match(output, /one that has expired/);
            assert.deepEqual(codesigned, []);
        });

        it("knows Apple's two certificates by their hashes", () => {
            const { run } = step(SIGN, 'Sign with the Developer ID');
            assert.deepEqual(
                [...run.matchAll(/^([0-9a-f]{64}) (https:\S+)$/gm)].map(([, ...pin]) => pin),
                [
                    [
                        'f16cd3c54c7f83cea4bf1a3e6a0819c8aaa8e4a1528fd144715f350643d2df3a',
                        'https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer',
                    ],
                    [
                        'b0b1730ecbc7ff4505142c49f1295e6eda6bcaed7e2c68c5be91b5a11001f024',
                        'https://www.apple.com/appleca/AppleIncRootCertificate.cer',
                    ],
                ],
            );
        });

        it("refuses a file that is not Apple's certificate", (t) => {
            const { status, output, calls, codesigned } = sign(t, { realPins: true });
            assert.equal(status, 1);
            assert.match(output, /FAILED/);
            assert.ok(!calls.some((call) => /^security import .*\.cer/.test(call)), calls.join('\n'));
            assert.deepEqual(codesigned, []);
        });
    });

    describe('Verify the signature', () => {
        const GOOD = [
            'Identifier=butler',
            'CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+7 location=embedded',
            'Timestamp=7 Dec 2026 at 07:01:20',
        ];

        /**
         * @param {import('node:test').TestContext} t
         * @param {string[]} details   what codesign says about the binary
         * @param {number} [verdict]   what codesign's own verification exits with
         */
        function verify(t, details, verdict = 0) {
            const b = bench(t);
            b.standIn('codesign', `[[ "$1" == --display ]] || exit ${verdict}\necho "$DETAILS" >&2`);
            return b.run(SIGN, 'Verify the signature', { ...step(SIGN, 'Verify the signature').env, DETAILS: details.join('\n') });
        }

        it("accepts a hardened, timestamped signature by this team's Developer ID", (t) => {
            const { status, output, calls } = verify(t, GOOD);
            assert.equal(status, 0, output);
            assert.equal(
                calls[0],
                'codesign --verify --strict --verbose=2 --test-requirement==' +
                    'identifier "butler" and anchor apple generic' +
                    ' and certificate 1[field.1.2.840.113635.100.6.2.6] exists' +
                    ' and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' +
                    ' and certificate leaf[subject.OU] = "8DSHWRDQ8C" to-sign/butler',
            );
        });

        it('refuses what codesign refuses, a signature without the hardened runtime, and one without a timestamp', (t) => {
            assert.notEqual(verify(t, GOOD, 3).status, 0);

            const soft = verify(
                t,
                GOOD.map((line) => line.replace('0x10000(runtime)', '0x0(none)')),
            );
            assert.equal(soft.status, 1);
            assert.match(soft.output, /::error::.*\(runtime\)/);

            const undated = verify(
                t,
                GOOD.map((line) => line.replace('Timestamp=', 'Signed Time=')),
            );
            assert.equal(undated.status, 1);
            assert.match(undated.output, /::error::.*Timestamp=/);
        });
    });

    describe('Notarize', () => {
        /**
         * @param {import('node:test').TestContext} t
         * @param {string} answer         what notarytool prints
         * @param {number} [exitCode]     what notarytool exits with
         * @param {number} [logExitCode]  what it exits with when asked for Apple's log
         */
        function notarize(t, answer, exitCode = 0, logExitCode = 0) {
            const b = bench(t);
            b.standIn('ditto');
            b.standIn(
                'xcrun',
                `[[ "$2" == submit ]] || { echo "the log Apple wrote"; exit ${logExitCode}; }\nprintf '%s' "$ANSWER"; exit ${exitCode}`,
            );
            // plutil -extract <key> raw -o - <file>, which exists on a Mac only.
            b.standIn(
                'plutil',
                `node -e '
                    const value = JSON.parse(require("fs").readFileSync(process.argv[2]))[process.argv[1]];
                    if (value === undefined) process.exit(1);
                    process.stdout.write(value);
                ' "$2" "$6"`,
            );
            const env = { ANSWER: answer, NOTARY_APPLE_ID: 'somebody@example.com', NOTARY_TEAM_ID: 'TEAM', NOTARY_PWD: APP_PASSWORD };
            return { ...b.run(SIGN, 'Notarize', env), read: b.read };
        }

        it('hands on the hash of the binary Apple accepted', (t) => {
            const { status, output, calls, read } = notarize(t, '{"id":"1-2-3","status":"Accepted"}');
            assert.equal(status, 0, output);
            assert.match(output, /the log Apple wrote/);
            const account = `--apple-id somebody@example.com --team-id TEAM --password ${APP_PASSWORD}`;
            assert.deepEqual(
                calls.filter((call) => /^(ditto|xcrun) /.test(call)).map((call) => call.replace(/\S+(?=\/notarize\.zip)/g, '<temp>')),
                [
                    'ditto -c -k --keepParent to-sign/butler <temp>/notarize.zip',
                    `xcrun notarytool submit <temp>/notarize.zip ${account} --wait --timeout 30m --output-format json`,
                    `xcrun notarytool log 1-2-3 ${account}`,
                ],
            );
            assert.equal(read('output'), `sha256=${sha256(UNSIGNED)}\n`);
            assert.ok(read('summary').includes(sha256(UNSIGNED)));
        });

        it("goes on without Apple's log when it cannot be fetched", (t) => {
            const { status, output } = notarize(t, '{"id":"1-2-3","status":"Accepted"}', 0, 1);
            assert.equal(status, 0, output);
        });

        it("refuses a binary Apple calls invalid, even when notarytool exits 0, and prints Apple's log", (t) => {
            const { status, output, calls, read } = notarize(t, '{"id":"1-2-3","status":"Invalid"}');
            assert.equal(status, 1);
            assert.match(output, /the log Apple wrote/);
            assert.match(output, /Its verdict: 'Invalid'/);
            assert.match(calls.at(-1) ?? '', /^xcrun notarytool log 1-2-3 /);
            assert.equal(read('output'), '');
        });

        for (const [what, answer, said] of /** @type {const} */ ([
            ['no answer', '', /No verdict from Apple/],
            ['an answer without a verdict', '{"message":"Unauthorized"}', /No verdict from Apple/],
            ['something else than an answer', 'Error: HTTP status code: 401', /No verdict from Apple/],
            ['a verdict that is still to come', '{"id":"1-2-3","status":"In Progress"}', /Its verdict: 'In Progress'/],
        ])) {
            it(`refuses ${what}, and says so`, (t) => {
                for (const exitCode of [0, 1]) {
                    const { status, output, read } = notarize(t, answer, exitCode);
                    assert.equal(status, 1);
                    assert.match(output, said);
                    assert.ok(output.includes(answer), output);
                    assert.equal(read('output'), '');
                }
            });
        }
    });

    describe('packaging and publishing', () => {
        // By the name the jobs give it, because zip takes options from one called ZIP.
        const ZIP_NAME = 'butler-1.2.3-macos-arm64.zip';
        const BINARY = '#!/bin/bash\necho "$1 of the signed binary"\n';

        /**
         * Lays out what the packaging job has downloaded, and zips it.
         *
         * @param {import('node:test').TestContext} t
         */
        function zipped(t) {
            const b = bench(t);
            // What the publishing job's Linux has, and an older Mac has not.
            b.standIn('sha256sum', 'shasum -a 256');
            mkdirSync(path.join(b.dir, 'package', 'config'), { recursive: true });
            writeFileSync(path.join(b.dir, 'package', 'butler'), BINARY);
            writeFileSync(path.join(b.dir, 'package', 'config', 'production_template.yaml'), 'template');
            const { status, output } = b.run(PACKAGE, 'Zip them', { ZIP_NAME });
            assert.equal(status, 0, output);
            return {
                zip: path.join(b.dir, ZIP_NAME),
                unzipped: path.join(b.dir, 'unzipped', 'butler'),
                /** @param {string} signed */
                smoke: (signed) => b.run(PACKAGE, 'Run the signed binary, out of the zip', { ZIP_NAME, SIGNED: signed }),
                /** @param {string} signed */
                publish: (signed) => b.run(PUBLISH, 'Verify the zip holds the binary that was signed', { ZIP_NAME, SIGNED: signed }),
            };
        }

        it('puts the binary at the top of the zip, with the other files beside it', (t) => {
            const { stdout } = spawnSync('unzip', ['-Z1', zipped(t).zip], { encoding: 'utf8' });
            assert.deepEqual(stdout.trim().split('\n').sort(), ['butler', 'config/', 'config/production_template.yaml']);
        });

        it('runs the binary as it ships, executable bit included, and publishes it', (t) => {
            const z = zipped(t);
            const ran = z.smoke(sha256(BINARY));
            assert.equal(ran.status, 0, ran.output);
            assert.match(ran.output, /--version of the signed binary/);
            const published = z.publish(sha256(BINARY));
            assert.equal(published.status, 0, published.output);
        });

        for (const [what, signed] of [
            ['another binary than the one signed', sha256('another')],
            ['anything when the signing job named no hash', ''],
        ]) {
            it(`refuses ${what}`, (t) => {
                const z = zipped(t);
                const ran = z.smoke(signed);
                assert.equal(ran.status, 1, ran.output);
                assert.ok(existsSync(z.unzipped), 'refused for another reason: nothing was unzipped');
                assert.doesNotMatch(ran.output, /of the signed binary/, 'it was run');
                const published = z.publish(signed);
                assert.equal(published.status, 1, published.output);
                assert.match(published.output, /Refusing to publish/);
            });
        }

        it('refuses a zip without the binary', (t) => {
            const z = zipped(t);
            writeFileSync(path.join(path.dirname(z.zip), 'other'), '');
            spawnSync('zip', ['-q', '-j', z.zip, path.join(path.dirname(z.zip), 'other')]);
            spawnSync('zip', ['-q', '-d', z.zip, 'butler']);
            assert.notEqual(z.publish(sha256(BINARY)).status, 0);
            assert.notEqual(z.publish(sha256('')).status, 0);
        });
    });
});
