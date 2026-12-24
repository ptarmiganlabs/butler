/**
 * The macOS build scripts, run where they can be: against stand-ins for the
 * build and Apple's tools, in a copy of the scripts.
 *
 *   npm run test:release-kit
 *
 * Neither script signs with the Developer ID: scripts/release-macos.sh leaves
 * that to ci.yaml's sign-macos-arm64 job, whose own shell
 * macos-signing.test.js runs, and an insiders build is signed ad hoc only. Here
 * the scripts run under /bin/bash with codesign, zip and the build's tools
 * replaced by scripts/test/apple-stand-ins/, which log what they are asked and
 * do the least the scripts need. The release-kit workflow runs this on macos-15,
 * under the /bin/bash 3.2 the release job runs the scripts with, and then runs
 * scripts/release-macos.sh for real.
 *
 * Nothing here reaches the real security: the stand-ins come first on PATH,
 * which is checked before anything runs, HOME is a folder of the test's own,
 * and the scripts run from a copy.
 *
 * The Windows release cannot run here at all. What is held below is its
 * wiring in ci.yaml: build, sign and publish in three jobs, the signing job
 * running nothing from the repository, and the publish step refusing a binary
 * sign-win64 did not verify. release-kit.yaml builds the unsigned binary on
 * windows-latest with scripts/release-win.ps1.
 *
 * Not a Jest suite: Jest's rootDir is src/. node:test, which needs nothing.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const STAND_INS = path.join(ROOT, 'scripts', 'test', 'apple-stand-ins');
/** What the release job runs the scripts with; on macOS it is bash 3.2. */
const BASH = '/bin/bash';
const skip = process.platform === 'win32' ? 'the macOS scripts are bash, and run on a Mac' : false;
// The insiders script stamps package.json with BSD sed's `-i ''`, which GNU sed reads otherwise.
const skipInsiders = process.platform === 'darwin' ? false : 'the insiders script uses BSD sed, and runs on a Mac';

const VERSION = '17.0.1';
/** What ships beside the binary, from src/config. */
const TEMPLATES = [
    'email_templates/failed-reload.handlebars',
    'log_appender_xml/scheduler/LocalLogConfig.xml',
    'production_template.yaml',
    'schedule_template.yaml',
    'slack_templates/failed-reload.handlebars',
    'teams_templates/failed-reload.handlebars',
];
/** What a person who runs Butler from the checkout may have in src/config too. */
const THEIR_OWN = ['butler-config.yaml', 'certificate/client_key.pem', 'my-schedule.yaml'];

/**
 * @typedef {object} Kit
 * @property {string} root     the repository folder the scripts run in, a copy
 * @property {string} release  its scripts/release-macos.sh
 * @property {string} insider  its scripts/insider-build-mac.sh
 * @property {string} log      what the stand-ins were asked, one line a call
 * @property {NodeJS.ProcessEnv} env
 */

/**
 * A copy of the scripts, a package.json that says VERSION, a src/config with the
 * templates and a person's own files in it, and the stand-ins first on PATH.
 *
 * @param {import('node:test').TestContext} t
 * @returns {Promise<Kit>}
 */
async function kit(t) {
    const dir = await mkdtemp(path.join(tmpdir(), 'butler-release-kit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'repository');
    for (const rel of ['scripts/release-macos.sh', 'scripts/insider-build-mac.sh']) {
        await cp(path.join(ROOT, rel), path.join(root, rel));
    }
    const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ ...pkg, version: VERSION }, null, 4));
    for (const name of [...TEMPLATES, ...THEIR_OWN]) {
        const file = path.join(root, 'src', 'config', name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, name);
    }
    await mkdir(path.join(root, 'node_modules', '.bin'), { recursive: true });
    await cp(path.join(STAND_INS, 'esbuild'), path.join(root, 'node_modules', '.bin', 'esbuild'));

    const home = path.join(dir, 'home');
    await mkdir(home);
    const log = path.join(dir, 'log');
    await writeFile(log, '');

    return {
        root,
        release: path.join(root, 'scripts', 'release-macos.sh'),
        insider: path.join(root, 'scripts', 'insider-build-mac.sh'),
        log,
        env: {
            PATH: `${STAND_INS}:/usr/bin:/bin`,
            HOME: home,
            LOG: log,
            DIST_FILE_NAME: 'butler',
            GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
        },
    };
}

/**
 * Runs a script to the end, in `cwd`: always a folder of the kit's, so that a
 * script that writes where it stands writes into the copy rather than into the
 * checkout running the tests.
 *
 * @param {string} script
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @returns {{ code: number | null, output: string }}
 */
function bash(script, env, cwd) {
    const { status, stdout, stderr } = spawnSync(BASH, [script], { env, cwd, encoding: 'utf8' });
    return { code: status, output: stdout + stderr };
}

/**
 * @param {string} file
 * @returns {Promise<string[]>}
 */
const lines = async (file) => (await readFile(file, 'utf8')).split('\n').filter(Boolean);

/**
 * @param {string} dir
 * @returns {Promise<string[]>}  every file below it, sorted
 */
const filesIn = async (dir) =>
    (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
        .sort();

describe("the macOS build scripts, against stand-ins for the build and Apple's tools", { skip }, () => {
    // Before anything runs: every tool the scripts would reach for the real
    // build with, and those that sign with the Developer ID and notarize,
    // resolves to its stand-in. One left out would otherwise fall through to
    // /usr/bin/security, which acts on the search list of whoever runs this.
    it('reaches no real tool: every one the scripts could call resolves to a stand-in', () => {
        const found = spawnSync(BASH, ['-c', 'for tool in security codesign xcrun zip npx node git; do command -v "$tool"; done'], {
            env: { PATH: `${STAND_INS}:/usr/bin:/bin` },
            encoding: 'utf8',
        })
            .stdout.trim()
            .split('\n');
        assert.equal(found.length, 7, found.join('\n'));
        assert.deepEqual(
            found.filter((tool) => path.dirname(tool) !== STAND_INS),
            [],
        );
    });

    describe('scripts/release-macos.sh', () => {
        it('builds the binary, signs it ad hoc only, and tries it', async (t) => {
            const k = await kit(t);
            const { code, output } = bash(k.release, k.env, k.root);
            assert.equal(code, 0, output);

            const calls = await lines(k.log);
            assert.match(calls[0], /^esbuild src\/butler\.js --bundle --outfile=\.\/build\/build\.cjs .* --minify /);
            assert.deepEqual(calls.slice(1), [
                'node --experimental-sea-config build-script/sea-config.json',
                'codesign --remove-signature butler',
                'npx postject butler NODE_SEA_BLOB build/sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 --macho-segment-name NODE_SEA',
                'codesign --sign - butler',
                "node -p require('./package.json').version",
                'butler --version',
            ]);
        });

        it('stages the templates in config/, and nothing else that lies in src/config or was left by an earlier build', async (t) => {
            const k = await kit(t);
            const extras = path.join(k.root, 'macos-arm64-extras');
            await mkdir(path.join(extras, 'config'), { recursive: true });
            await writeFile(path.join(extras, 'config', 'left-over.yaml'), '');
            const { code, output } = bash(k.release, k.env, k.root);
            assert.equal(code, 0, output);
            assert.deepEqual(
                await filesIn(extras),
                TEMPLATES.map((name) => `config/${name}`),
            );
        });

        it('builds anew where an earlier build left its binary', async (t) => {
            const k = await kit(t);
            await writeFile(path.join(k.root, 'butler'), 'an earlier build', { mode: 0o444 });
            const { code, output } = bash(k.release, k.env, k.root);
            assert.equal(code, 0, output);
            assert.equal(await readFile(path.join(k.root, 'butler'), 'utf8'), await readFile(path.join(STAND_INS, 'node'), 'utf8'));
        });

        for (const [what, reported] of /** @type {const} */ ([
            ['another version', '17.0.10'],
            ['a version with something else where the dots are', '17x0x1'],
            ['an error that mentions the version', 'Error: 17.0.1 cannot start'],
            ['nothing', ''],
        ])) {
            it(`refuses a binary that reports ${what}`, async (t) => {
                const k = await kit(t);
                const { code, output } = bash(k.release, { ...k.env, FAKE_VERSION: reported }, k.root);
                assert.equal(code, 1, output);
                assert.match(output, /::error::The built binary reports version '[^]*', expected '17\.0\.1'\./);
            });
        }

        it('refuses a binary that does not run', async (t) => {
            const k = await kit(t);
            const { code, output } = bash(k.release, { ...k.env, FAKE_VERSION_EXIT: '133' }, k.root);
            assert.equal(code, 1, output);
            assert.match(output, /::error::The built binary failed to run/);
        });
    });

    describe('scripts/insider-build-mac.sh', { skip: skipInsiders }, () => {
        it('builds, signs ad hoc and zips, with no secret and no keychain', async (t) => {
            const k = await kit(t);
            const { code, output } = bash(k.insider, k.env, k.root);
            assert.equal(code, 0, output);

            const calls = await lines(k.log);
            const zip = 'butler--macos-arm64--0123456789abcdef0123456789abcdef01234567.zip';
            const order = [
                calls.indexOf('codesign --remove-signature butler'),
                calls.findIndex((c) => c.startsWith('npx postject butler NODE_SEA_BLOB ')),
                calls.indexOf('codesign --sign - ./butler'),
                calls.indexOf(`zip -r ./${zip} ./butler -x *.DS_Store`),
                calls.findIndex((c) => c.startsWith(`zip -u -r ../${zip} ./config/email_templates `)),
            ];
            assert.ok(
                order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
                `out of order or missing (${order.join(', ')}):\n${calls.join('\n')}`,
            );
            assert.ok(existsSync(path.join(k.root, zip)), 'the zip the workflow uploads');
            // Nothing of the Developer ID: no keychain, no identity, no Apple.
            assert.deepEqual(
                calls.filter((c) => /^(security|xcrun) /.test(c)),
                [],
            );
            assert.deepEqual(
                calls.filter(
                    (c) => c.startsWith('codesign') && !['codesign --remove-signature butler', 'codesign --sign - ./butler'].includes(c),
                ),
                [],
            );
            const pkg = JSON.parse(await readFile(path.join(k.root, 'package.json'), 'utf8'));
            assert.match(pkg.version, /^\d+\.\d+\.\d+-\d{8}-abc1234$/, 'the insiders version stamp');
            assert.ok(!existsSync(path.join(k.root, 'build', 'build.cjs')), 'the bundle is left behind');
        });
    });
});

// The workflows that run the scripts, read as GitHub reads them.
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
/** @param {string} name */
const workflow = (name) => /** @type {any} */ (load(readFileSync(path.join(WORKFLOWS, name), 'utf8')));
/** @param {string} script */
const required = (script) =>
    [...readFileSync(path.join(ROOT, 'scripts', script), 'utf8').matchAll(/^: "\$\{([A-Z_]+):\?/gm)].map((m) => m[1]);

describe('the workflows that run the macOS scripts', () => {
    const release = workflow('ci.yaml').jobs['build-macos-arm64'];
    const buildStep = release.steps.find((/** @type {any} */ s) => s.run?.includes('scripts/release-macos.sh'));
    const insiders = workflow('insiders-build.yaml').jobs['insiders-build'];
    const insiderStep = insiders.steps.find((/** @type {any} */ s) => s.run?.includes('scripts/insider-build-mac.sh'));

    it('build the release binary on macos-15, with no secret at all', () => {
        assert.equal(release['runs-on'], 'macos-15');
        assert.ok(buildStep, 'no step runs scripts/release-macos.sh');
        assert.doesNotMatch(JSON.stringify(release), /secrets\./);
        assert.equal(release.environment, undefined);
        assert.deepEqual(release.permissions, { contents: 'read' });
    });

    it('build the insiders binary on macos-15, with no secret at all', () => {
        assert.ok(insiders.strategy.matrix.os.includes('macos-15'));
        assert.ok(!insiders.strategy.matrix.os.includes('mac-build2'), 'a leg still asks for the build Mac');
        assert.equal(insiderStep.if, "matrix.os == 'macos-15'");
        assert.doesNotMatch(JSON.stringify(insiderStep), /secrets\./);
        // GITHUB_SHA is the runner's own.
        assert.deepEqual(
            required('insider-build-mac.sh').filter((name) => !(name in (insiderStep.env ?? {})) && name !== 'GITHUB_SHA'),
            [],
        );
    });

    it('name neither build.keychain nor the shared keychain password, anywhere they could be used', () => {
        // The workflows whole, and the shell the scripts run: comments may say
        // why the names are gone, code may not use them.
        const sources = [
            ...readdirSync(WORKFLOWS).map((name) => ({
                file: `.github/workflows/${name}`,
                text: readFileSync(path.join(WORKFLOWS, name), 'utf8'),
            })),
            ...['release-macos.sh', 'insider-build-mac.sh'].map((name) => ({
                file: `scripts/${name}`,
                text: readFileSync(path.join(ROOT, 'scripts', name), 'utf8')
                    .split('\n')
                    .filter((line) => !/^\s*#/.test(line))
                    .join('\n'),
            })),
        ];
        const found = sources.filter(({ text }) => /build\.keychain|MACOS_CI_KEYCHAIN_PWD/.test(text)).map(({ file }) => file);
        assert.deepEqual(found, []);
    });
});

// The Windows release, in ci.yaml's three jobs. None of it can run here: it needs
// Windows and the Azure signing credential. What can be held is its wiring, the
// reason it is three jobs (plabs-house-rules, rules/ci/public-repositories.md),
// and the publish step that checks the zip against what sign-win64 verified.
/** GitHub's own runners, the only ones a public repository may use. */
const HOSTED = ['ubuntu-latest', 'ubuntu-slim', 'ubuntu-24.04-arm', 'windows-latest', 'macos-15'];
/** @param {any} job @returns {string[]} the labels a job may ask for, matrix legs included */
const runsOn = (job) => (job['runs-on'] === '${{ matrix.os }}' ? job.strategy.matrix.os : [job['runs-on']].flat());
/** @param {any} job */
const runs = (job) => (job.steps ?? []).map((/** @type {any} */ s) => s.run ?? '').join('\n');

describe('the Windows release jobs', () => {
    const ci = workflow('ci.yaml');
    const build = ci.jobs['build-win64'];
    const sign = ci.jobs['sign-win64'];
    const publish = ci.jobs['publish-win64'];
    const insiders = workflow('insiders-build.yaml').jobs['insiders-build'];

    it('replace release-win64, which asked for a self-hosted runner that never starts', () => {
        assert.equal(ci.jobs['release-win64'], undefined);
        assert.deepEqual(
            [build, sign, publish].map((job) => job['runs-on']),
            ['windows-latest', 'windows-latest', 'ubuntu-latest'],
        );
    });

    it('sign in a job that runs nothing from the repository', () => {
        // No checkout, no npm and no script of the repository's: a compromised
        // dependency must not be able to reach the OIDC token.
        const uses = sign.steps.map((/** @type {any} */ s) => s.uses?.split('@')[0]).filter(Boolean);
        assert.deepEqual(uses, ['actions/download-artifact', 'azure/login', 'azure/artifact-signing-action', 'actions/upload-artifact']);
        assert.doesNotMatch(runs(sign), /\bnpm\b|\bnpx\b|\bnode\b|\.\/scripts|\.\\scripts/);
    });

    it('give the signing credential to sign-win64 alone, in the master-only environment', () => {
        assert.equal(sign.environment, 'release-signing');
        assert.deepEqual(sign.permissions, { 'id-token': 'write', contents: 'read' });
        const holding = [];
        for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name))) {
            for (const [name, job] of Object.entries(workflow(file).jobs ?? {})) {
                if (/vars\.(AZURE|SIGNING)_/.test(JSON.stringify(job))) holding.push(`${file} ${name}`);
            }
        }
        assert.deepEqual(holding, ['ci.yaml sign-win64']);
        for (const job of [build, publish]) {
            assert.equal(job.environment, undefined);
            assert.doesNotMatch(JSON.stringify(job), /secrets\./);
        }
        assert.deepEqual(build.permissions, { contents: 'read' });
    });

    it('use no cache where the signing credential is', () => {
        assert.equal(sign['cache-mode'], 'none');
    });

    it('sign only what build-win64 recorded, as Ptarmigan Labs AB, and hand on the hash it verified', () => {
        assert.match(runs(sign), /throw "Refusing to sign: the artifact does not match the digest build-win64 recorded\."/);
        const verify = sign.steps.find((/** @type {any} */ s) => s.id === 'verify');
        assert.match(verify.run, /\$signer -cne 'Ptarmigan Labs AB'/);
        assert.match(verify.run, /verify \/pa \/v to-sign\\butler\.exe/);
        assert.match(verify.run, /GITHUB_OUTPUT -Value "sha256=\$hash"/);
        assert.equal(sign.outputs.signed_sha256, '${{ steps.verify.outputs.sha256 }}');
        const zip = publish.steps.find((/** @type {any} */ s) => s.name === 'Zip it');
        assert.equal(zip.env.SIGNED_SHA256, '${{ needs.sign-win64.outputs.signed_sha256 }}');
    });

    it('rehearse signing without publishing anything', () => {
        assert.match(build.if, /github\.event_name == 'workflow_dispatch' && inputs\.rehearse_signing/);
        assert.equal(sign.if, "${{ !cancelled() && needs.build-win64.result == 'success' }}");
        assert.match(publish.if, /needs\.release-please\.outputs\.releases_created == 'true'/);
        assert.match(publish.if, /needs\.sign-win64\.result == 'success'/);
    });

    it("attach the zip under the name the release's Windows asset has always had", () => {
        const attach = publish.steps.find((/** @type {any} */ s) => s.uses?.startsWith('ncipollo/release-action'));
        assert.equal(attach.with.artifacts, './butler-${{ needs.release-please.outputs.release_version }}-win.zip');
        assert.equal(
            publish.steps.find((/** @type {any} */ s) => s.name === 'Zip it').env.ZIP_NAME,
            'butler-${{ needs.release-please.outputs.release_version }}-win.zip',
        );
    });

    it('publish only a zip whose butler.exe is the binary sign-win64 verified', { skip }, async (t) => {
        // The step itself, run as the runner runs a step with no shell named,
        // in a folder laid out as the two downloads leave it.
        const zip = publish.steps.find((/** @type {any} */ s) => s.name === 'Zip it');
        const dir = await mkdtemp(path.join(tmpdir(), 'butler-publish-win64-'));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const script = path.join(dir, 'step.sh');
        await writeFile(script, zip.run);
        const run = async (/** @type {string} */ signed, /** @type {string} */ name) => {
            const work = path.join(dir, name);
            await mkdir(path.join(work, 'package', 'config'), { recursive: true });
            await writeFile(path.join(work, 'package', 'butler.exe'), 'the binary sign-win64 verified');
            await writeFile(path.join(work, 'package', 'config', 'production_template.yaml'), 'template');
            return spawnSync(BASH, ['-e', script], {
                cwd: work,
                env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ZIP_NAME: 'butler-9.9.9-win.zip', SIGNED_SHA256: signed },
                encoding: 'utf8',
            });
        };
        const verified = spawnSync('/bin/sh', ['-c', "printf '%s' 'the binary sign-win64 verified' | sha256sum | cut -d' ' -f1"], {
            env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
            encoding: 'utf8',
        }).stdout.trim();
        assert.match(verified, /^[0-9a-f]{64}$/);

        // PowerShell's Get-FileHash, which sign-win64 uses, writes the hash in capitals.
        const good = await run(verified.toUpperCase(), 'good');
        assert.equal(good.status, 0, good.stdout + good.stderr);
        assert.match(good.stdout, /is the one sign-win64 verified/);

        const swapped = await run('0'.repeat(64), 'swapped');
        assert.notEqual(swapped.status, 0, 'a binary sign-win64 never verified was zipped for publishing');
        assert.match(swapped.stdout, /is not the binary sign-win64 verified/);

        const none = await run('', 'none');
        assert.notEqual(none.status, 0, 'published without a hash from sign-win64');
        assert.match(none.stdout, /recorded no hash/);
    });

    it('build the insiders Windows binary on windows-latest, unsigned, with no secret', () => {
        assert.ok(insiders.strategy.matrix.os.includes('windows-latest'));
        const step = insiders.steps.find((/** @type {any} */ s) => s.run?.includes('scripts/insider-build-win.ps1'));
        assert.equal(step.if, "matrix.os == 'windows-latest'");
        assert.doesNotMatch(JSON.stringify(step), /secrets\./);
        const code = readFileSync(path.join(ROOT, 'scripts', 'insider-build-win.ps1'), 'utf8')
            .split('\n')
            .filter((line) => !/^\s*#/.test(line))
            .join('\n');
        assert.doesNotMatch(code, /\bsign \/|THUMBPRINT/);
    });
});

describe('every workflow', () => {
    const files = readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name));

    it('runs every job on a GitHub-hosted runner', () => {
        // The organisation's self-hosted runner groups do not admit public
        // repositories, so a job that asks for one queues for a day and is
        // cancelled, and nothing reports a failure.
        const elsewhere = [];
        for (const file of files) {
            for (const [name, job] of Object.entries(workflow(file).jobs ?? {})) {
                for (const label of runsOn(job)) if (!HOSTED.includes(label)) elsewhere.push(`${file} ${name}: ${label}`);
            }
        }
        assert.deepEqual(elsewhere, []);
    });

    it('gives every job a timeout', () => {
        // But the agentic workflow's lock file, which gh aw compile writes from
        // its .md, where the agent's timeout is set.
        const without = [];
        for (const file of files.filter((name) => !name.endsWith('.lock.yml'))) {
            for (const [name, job] of Object.entries(workflow(file).jobs ?? {})) {
                if (!(job['timeout-minutes'] > 0)) without.push(`${file} ${name}`);
            }
        }
        assert.deepEqual(without, []);
    });

    it('gives the release token to release-please alone, in a job with no npm and no repository code', () => {
        const token = /\bsecrets\s*(\.\s*|\[\s*')(\w+_)?PAT\b/i;
        const holders = [];
        for (const file of files) {
            const { jobs = {}, ...rest } = workflow(file);
            for (const [name, part] of [['every job', rest], ...Object.entries(jobs)]) {
                if (token.test(JSON.stringify(part))) holders.push(`${file} ${name}`);
            }
        }
        assert.deepEqual(holders, ['ci.yaml release-please']);

        const { steps, ...job } = workflow('ci.yaml').jobs['release-please'];
        assert.deepEqual(
            steps.map((/** @type {any} */ s) => [s.uses?.split('@')[0] ?? s.run, token.test(JSON.stringify(s))]),
            [
                ['echo "$GITHUB_REF"', false],
                ['googleapis/release-please-action', true],
                ['echo "$RELEASE_PLEASE_OUTPUT"', false],
            ],
        );
        assert.doesNotMatch(JSON.stringify(job), /secrets/);
        assert.deepEqual(job.permissions, {});
        // What the other jobs read the release from.
        assert.equal(steps[1].id, 'release');
        assert.ok(Object.values(job.outputs).every((output) => output.startsWith('${{ steps.release.outputs')));
    });

    it('names no retired signing secret, deploy variable or self-hosted runner', () => {
        const found = files.filter((name) =>
            /WIN_CODESIGN_|CODESIGN_WIN_|BUTLER_INSIDER_|win-code-sign|self-hosted|host2-win/.test(
                readFileSync(path.join(WORKFLOWS, name), 'utf8')
                    .split('\n')
                    .filter((line) => !/^\s*#/.test(line))
                    .join('\n'),
            ),
        );
        assert.deepEqual(found, []);
    });
});
