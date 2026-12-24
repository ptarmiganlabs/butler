/**
 * How the API documentation in docs/api_doc is kept current, in two of ci.yaml's
 * jobs: their wiring, and the committing step's own shell, cut out of ci.yaml and
 * run against a repository on disk.
 *
 *   npm run test:release-kit
 *
 * The job that builds the files runs repository code, and cannot write to the
 * repository. The one that commits them can, and runs none, so what it does is
 * written out in the workflow. For real it runs only on master, so without this a
 * fault in it would be found there.
 *
 * What builds the files, scripts/build-api-docs.sh, needs Butler's dependencies
 * and the network. release-kit.yaml runs it on pull requests that change a script
 * or a workflow.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { load } from 'js-yaml';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const WORKFLOWS = path.join(ROOT, '.github', 'workflows');
const skip = process.platform === 'win32' ? 'the step is bash, and runs on Linux' : false;

/** @param {string} name */
const workflow = (name) => /** @type {any} */ (load(readFileSync(path.join(WORKFLOWS, name), 'utf8')));
const ci = workflow('ci.yaml');
const [build, commit] = [ci.jobs['build-api-docs'], ci.jobs['commit-api-docs']];

const FILES = ['butler-api.html', 'butler-api.json', 'butler-api.yaml'];
/** @param {any} job @param {string} action @returns {any} what the job gives an action it uses once */
const given = (job, action) => {
    const steps = job.steps.filter((/** @type {any} */ s) => s.uses?.startsWith(`actions/${action}@`));
    assert.equal(steps.length, 1, `${action}, once`);
    return steps[0].with;
};

describe('the API documentation jobs', () => {
    it('run on master, after release-please, and not in a rehearsal', () => {
        assert.deepEqual([build.needs, commit.needs], ['release-please', 'build-api-docs']);
        assert.equal(build.if, "github.ref == 'refs/heads/master' && !inputs.rehearse_signing");
        // Skipped with the job it waits for, which a condition of its own could undo.
        assert.equal(commit.if, undefined);
    });

    it('hold up no other job, so that a release does not fail over its documentation', () => {
        const waiting = Object.entries(ci.jobs).filter(([, job]) => [job.needs ?? []].flat().some((id) => id.endsWith('-api-docs')));
        assert.deepEqual(
            waiting.map(([id]) => id),
            ['commit-api-docs'],
        );
    });

    it('build with read-only access, no token and no secret', () => {
        assert.deepEqual(build.permissions, { contents: 'read' });
        assert.deepEqual(given(build, 'checkout'), { 'persist-credentials': false });
        assert.doesNotMatch(JSON.stringify([build, ci.env ?? null]), /\bsecrets\b|github\.token|GITHUB_TOKEN/i);
    });

    it('commit without npm or repository code', () => {
        assert.deepEqual(commit.permissions, { contents: 'write' });
        // The commit this run built from, with what a push needs.
        assert.deepEqual(given(commit, 'checkout'), { 'persist-credentials': true });
        assert.deepEqual(
            commit.steps.map((/** @type {any} */ s) => [s.name, s.uses?.split('@')[0]]),
            [
                ['Checkout repository', 'actions/checkout'],
                ['Download the three files', 'actions/download-artifact'],
                ['Commit them to master, if they changed', undefined],
            ],
        );
        const { run, shell } = commit.steps.at(-1);
        assert.equal(shell, 'bash');
        assert.doesNotMatch(run, /\b(npm|npx|node|source|eval)\b|\.sh\b|scripts\//);
        // An expression would be pasted into the shell before it runs.
        assert.doesNotMatch(run, /\$\{\{/);
    });

    it('fail when a step of theirs does', () => {
        assert.doesNotMatch(JSON.stringify([build, commit]), /continue-on-error/);
    });

    it('hand over the files under one name', () => {
        const [sent, taken] = [given(build, 'upload-artifact'), given(commit, 'download-artifact')];
        assert.deepEqual([sent.name, sent.path, sent['if-no-files-found']], ['api-docs', 'docs/api_doc/butler-api.*', 'error']);
        assert.deepEqual(taken, { name: 'api-docs', path: '${{ runner.temp }}/api-docs' });
        assert.deepEqual(
            readdirSync(path.join(ROOT, 'docs/api_doc')).filter((name) => name.startsWith('butler-api.')),
            FILES,
        );
    });

    it('build as release-kit.yaml does on pull requests', () => {
        const tried = workflow('release-kit.yaml').jobs['api-docs'];
        /** @param {any} job @param {number} index */
        const commands = (job, index) => job.steps.filter((/** @type {any} */ s) => s.run)[index].run.split('\n')[0];
        for (const index of [0, 1]) assert.equal(commands(tried, index), commands(build, index));
        assert.equal(commands(build, 0), 'npm ci --omit=dev --ignore-scripts');
        assert.equal(commands(build, 1), 'bash ./scripts/build-api-docs.sh');
        assert.deepEqual([tried['runs-on'], tried.if], [build['runs-on'], undefined]);
        assert.deepEqual(tried.permissions, { contents: 'read' });
    });

    it('build the page with one exact version of Redocly', () => {
        const script = readFileSync(path.join(ROOT, 'scripts/build-api-docs.sh'), 'utf8');
        assert.match(script, /^REDOCLY_VERSION=\d+\.\d+\.\d+$/m);
        assert.deepEqual(script.match(/@redocly\/cli\S*/g), ['@redocly/cli@$REDOCLY_VERSION"']);
    });
});

describe('the step that commits the API documentation', { skip }, () => {
    /**
     * A bare repository standing in for GitHub's, a checkout of its master as
     * actions/checkout makes it, and the folder the files are handed over in.
     *
     * @param {import('node:test').TestContext} t
     */
    function repository(t) {
        const base = mkdtempSync(path.join(tmpdir(), 'butler-api-docs-'));
        t.after(() => rmSync(base, { recursive: true, force: true }));
        const [remote, seed, checkout, temp] = ['remote.git', 'seed', 'checkout', 'temp'].map((name) => path.join(base, name));
        // None of the machine's own git settings: they could sign, or run hooks.
        const env = {
            PATH: process.env.PATH,
            HOME: base,
            RUNNER_TEMP: temp,
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_NOSYSTEM: '1',
        };
        /** @param {string} cwd @param {...string} args */
        const git = (cwd, ...args) => {
            const { status, stdout, stderr } = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
            assert.equal(status, 0, `git ${args.join(' ')}: ${stderr}`);
            return stdout.trim();
        };
        /** @param {string} folder @param {Record<string, string>} files */
        const write = (folder, files) => {
            mkdirSync(folder, { recursive: true });
            for (const [name, content] of Object.entries(files)) writeFileSync(path.join(folder, name), content);
        };
        const as = ['-c', 'user.name=Someone', '-c', 'user.email=someone@example.com'];

        git(base, 'init', '-q', '--bare', '-b', 'master', remote);
        git(base, 'init', '-q', '-b', 'master', seed);
        write(path.join(seed, 'docs/api_doc'), {
            ...Object.fromEntries(FILES.map((name) => [name, `old ${name}\n`])),
            'README.md': 'kept\n',
        });
        git(seed, 'add', '.');
        git(seed, ...as, 'commit', '-q', '-m', 'first');
        git(seed, 'push', '-q', remote, 'master');
        git(base, 'clone', '-q', '--depth', '1', pathToFileURL(remote).href, checkout);
        const start = git(checkout, 'rev-parse', 'HEAD');

        return {
            remote,
            start,
            handedOver: path.join(temp, 'api-docs'),
            /** @param {Record<string, string>} [changed] the files as built, the old ones where not given */
            handOver: (changed = {}) =>
                write(path.join(temp, 'api-docs'), { ...Object.fromEntries(FILES.map((name) => [name, `old ${name}\n`])), ...changed }),
            /** @param {...string} args */
            onMaster: (...args) => git(remote, ...args),
            /** Another push, which reaches master while this run builds. */
            someoneElsePushes: () => {
                write(seed, { 'code.js': 'newer\n' });
                git(seed, 'add', '.');
                git(seed, ...as, 'commit', '-q', '-m', 'newer');
                git(seed, 'push', '-q', remote, 'master');
                return git(seed, 'rev-parse', 'HEAD');
            },
            run: () => {
                // As GitHub runs `shell: bash`.
                const script = path.join(base, 'step.sh');
                writeFileSync(script, commit.steps.at(-1).run);
                const { status, stdout, stderr } = spawnSync('/bin/bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
                    cwd: checkout,
                    env: { ...env, GITHUB_SHA: start },
                    encoding: 'utf8',
                });
                return { status, output: stdout + stderr };
            },
        };
    }

    it('commits the files that changed, and nothing else that was handed over', (t) => {
        const { start, handOver, onMaster, run } = repository(t);
        handOver({
            'butler-api.yaml': 'new yaml\n',
            'butler-api.html': 'new html\n',
            'README.md': 'not mine\n',
            'butler-api.js': 'nor this\n',
        });
        const { status, output } = run();
        assert.equal(status, 0, output);
        assert.equal(onMaster('rev-parse', 'master^'), start);
        assert.equal(onMaster('diff', '--name-only', start, 'master'), 'docs/api_doc/butler-api.html\ndocs/api_doc/butler-api.yaml');
        assert.equal(onMaster('show', 'master:docs/api_doc/butler-api.yaml'), 'new yaml');
        assert.equal(
            onMaster('log', '-1', '--format=%an <%ae> %s', 'master'),
            'GitHub action <mountaindude@users.noreply.github.com> Auto-adding API docs',
        );
    });

    it('commits nothing when nothing changed', (t) => {
        const { start, handOver, onMaster, run } = repository(t);
        handOver();
        const { status, output } = run();
        assert.equal(status, 0, output);
        assert.match(output, /up to date/);
        assert.equal(onMaster('rev-parse', 'master'), start);
    });

    for (const [name, what, spoil] of /** @type {[string, string, (file: string) => void][]} */ ([
        ['butler-api.json', 'missing', (file) => rmSync(file)],
        ['butler-api.yaml', 'empty', (file) => writeFileSync(file, '')],
        ['butler-api.html', 'a link', (file) => (rmSync(file), symlinkSync('/etc/hosts', file))],
    ])) {
        it(`fails and commits nothing when ${name} is ${what}`, (t) => {
            const { start, handOver, handedOver, onMaster, run } = repository(t);
            handOver(Object.fromEntries(FILES.map((file) => [file, `new ${file}\n`])));
            spoil(path.join(handedOver, name));
            const { status, output } = run();
            assert.notEqual(status, 0, output);
            assert.match(output, new RegExp(`handed over no ${name}`));
            assert.equal(onMaster('rev-parse', 'master'), start);
        });
    }

    it('leaves master as it is when a newer push got there first', (t) => {
        const { handOver, someoneElsePushes, onMaster, run } = repository(t);
        handOver({ 'butler-api.json': 'new json\n' });
        const newer = someoneElsePushes();
        const { status, output } = run();
        assert.equal(status, 0, output);
        assert.match(output, new RegExp(`::notice::.*${newer}`));
        assert.equal(onMaster('rev-parse', 'master'), newer);
    });

    it('fails when master takes no push for another reason', (t) => {
        const { remote, start, handOver, onMaster, run } = repository(t);
        handOver({ 'butler-api.json': 'new json\n' });
        writeFileSync(path.join(remote, 'hooks/pre-receive'), '#!/bin/sh\necho "protected branch" >&2\nexit 1\n', { mode: 0o755 });
        const { status, output } = run();
        assert.notEqual(status, 0, output);
        assert.match(output, /protected branch/);
        assert.equal(onMaster('rev-parse', 'master'), start);
    });
});
