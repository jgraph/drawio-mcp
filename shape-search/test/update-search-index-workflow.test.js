// Runs the step "Merge the index PR" of .github/workflows/update-search-index.yml
// the way GitHub Actions does (its `if`, its `env`, its script in bash -eo
// pipefail) against a fake gh that plays the repository's pull requests, and
// checks that the step merges an index PR only at a head that changes nothing
// but the two generated files, and only while that head's index is complete.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'update-search-index.yml');
const STEP = 'Merge the index PR';
const REPO = 'jgraph/drawio-mcp';
const HAS_JQ = spawnSync('jq', ['--version']).status === 0;

// The step's `if`, `env` and `run` from the workflow file. Reads only the
// shapes the workflow uses: plain `key: value` lines, an `env` mapping and a
// `run: |` block.
function readStep(name)
{
  const lines = fs.readFileSync(WORKFLOW, 'utf8').split('\n');
  const start = lines.findIndex(function(line)
  {
    return line.trim() === '- name: ' + name;
  });
  assert.ok(start >= 0, 'no step "' + name + '" in the workflow');
  const dash = lines[start].indexOf('-');
  const keyIndent = dash + 2;
  const step = { env: {} };
  let i = start + 1;

  function indentOf(line)
  {
    return line.length - line.trimStart().length;
  }

  function unquote(value)
  {
    return value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }

  while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > dash))
  {
    const line = lines[i];
    const m = /^([\w-]+):\s*(.*)$/.exec(line.trim());
    i++;

    if (m == null || indentOf(line) !== keyIndent)
    {
      continue;
    }

    if (m[1] === 'env')
    {
      while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > keyIndent))
      {
        const entry = /^([\w-]+):\s*(.*)$/.exec(lines[i].trim());

        if (entry != null)
        {
          step.env[entry[1]] = unquote(entry[2]);
        }

        i++;
      }
    }
    else if (m[1] === 'run' && m[2] === '|')
    {
      const block = [];

      while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > keyIndent))
      {
        block.push(lines[i]);
        i++;
      }

      const blockIndent = Math.min.apply(null, block.filter(function(line)
      {
        return line.trim() !== '';
      }).map(indentOf));
      step.run = block.map(function(line)
      {
        return line.slice(blockIndent);
      }).join('\n') + '\n';
    }
    else
    {
      step[m[1]] = unquote(m[2]);
    }
  }

  assert.ok(step.run, 'step "' + name + '" has no run block');
  return step;
}

// GitHub's expression syntax as far as the step uses it: context paths (with
// hyphens), 'strings', true/false/null, ==, != (strings compared ignoring
// case, null equal to ''), !, &&, || and parentheses.
function evaluate(expression, context)
{
  const tokens = [];
  const re = /\s*(?:('(?:[^']|'')*')|(==|!=|&&|\|\||!|\(|\))|([A-Za-z_][\w.-]*))/y;
  let pos = 0;

  while (pos < expression.trim().length)
  {
    re.lastIndex = pos;
    const m = re.exec(expression.trim());
    assert.ok(m != null, 'cannot read expression: ' + expression);
    pos = re.lastIndex;
    tokens.push(m[1] != null ? { str: m[1].slice(1, -1).replace(/''/g, '\'') } :
      m[2] != null ? { op: m[2] } : { path: m[3] });
  }

  let k = 0;

  function peek(op)
  {
    return k < tokens.length && tokens[k].op === op;
  }

  function primary()
  {
    const t = tokens[k++];
    assert.ok(t != null, 'expression ends early: ' + expression);

    if (t.op === '(')
    {
      const value = or();
      assert.ok(peek(')'), 'missing ) in ' + expression);
      k++;
      return value;
    }
    else if (t.str != null)
    {
      return t.str;
    }
    else if (t.path === 'true' || t.path === 'false' || t.path === 'null')
    {
      return JSON.parse(t.path);
    }

    assert.ok(t.path != null && !peek('('), 'unsupported in this test: ' + expression);
    return t.path.split('.').reduce(function(obj, key)
    {
      return obj != null && Object.hasOwn(obj, key) ? obj[key] : null;
    }, context);
  }

  function unary()
  {
    if (peek('!'))
    {
      k++;
      return !unary();
    }

    return primary();
  }

  function norm(value)
  {
    return value == null ? '' : String(value).toLowerCase();
  }

  function equality()
  {
    let value = unary();

    while (peek('==') || peek('!='))
    {
      const op = tokens[k++].op;
      const equal = norm(value) === norm(unary());
      value = op === '==' ? equal : !equal;
    }

    return value;
  }

  function and()
  {
    let value = equality();

    while (peek('&&'))
    {
      k++;
      const right = equality();
      value = value ? right : value;
    }

    return value;
  }

  function or()
  {
    let value = and();

    while (peek('||'))
    {
      k++;
      const right = and();
      value = value ? value : right;
    }

    return value;
  }

  const value = or();
  assert.ok(k === tokens.length, 'cannot read expression: ' + expression);
  return value;
}

function interpolate(value, context)
{
  return value.replace(/\$\{\{(.*?)\}\}/g, function(all, expression)
  {
    const result = evaluate(expression, context);
    return result == null ? '' : String(result);
  });
}

// A gh that answers from a JSON state file: pull requests (number, headRef,
// base, state, head), commits (the files the compare API lists for a head)
// and indexes (the text of search-index.json at a ref, which the contents API
// returns raw only, as GitHub does for a file above 1 MB).
// It logs every call, records merges, and can move a PR's head right before a
// merge, as a push to its branch between the check and the merge would, or
// refuse the merge as main does while its required checks aren't green.
const FAKE_GH = String.raw`
const fs = require('fs');
const { execFileSync } = require('child_process');
const file = process.env.FAKE_GH_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);

function save()
{
  fs.writeFileSync(file, JSON.stringify(state));
}

function fail(message)
{
  save();
  process.stderr.write(message + '\n');
  process.exit(1);
}

function option(name)
{
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

// gh api's endpoint: its one argument that is no option (each takes a value).
function endpoint()
{
  for (let i = 1; i < args.length; i++)
  {
    if (args[i].startsWith('-'))
    {
      i++;
    }
    else
    {
      return args[i];
    }
  }

  return '';
}

function findPr(selector)
{
  if (/^\d+$/.test(selector))
  {
    return state.prs.find(function(pr)
    {
      return String(pr.number) === selector;
    });
  }

  // gh takes a branch's open PR, else its most recent one.
  const prs = state.prs.filter(function(pr)
  {
    return pr.headRef === selector;
  });
  const open = prs.find(function(pr)
  {
    return pr.state === 'OPEN';
  });
  return open || prs.sort(function(a, b)
  {
    return b.number - a.number;
  })[0];
}

function print(value)
{
  const filter = option('--jq');

  if (filter != null)
  {
    process.stdout.write(execFileSync('jq', ['-r', filter], { input: JSON.stringify(value) }));
  }
  else
  {
    process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value) + '\n');
  }
}

if (option('--repo') != null && option('--repo') !== state.repo)
{
  fail('fake gh: wrong repository ' + option('--repo'));
}

if (args[0] === 'pr' && ['diff', 'view', 'merge'].includes(args[1]))
{
  const pr = findPr(args[2]);

  if (pr == null)
  {
    fail('no pull requests found for branch "' + args[2] + '"');
  }

  if (args[1] === 'diff')
  {
    if (!args.includes('--name-only'))
    {
      fail('fake gh: pr diff only with --name-only');
    }

    // gh prints the b/ path of each "diff --git" line: a rename shows its new name.
    print(state.commits[pr.head].files.map(function(f)
    {
      return f.filename;
    }).join('\n') + '\n');
  }
  else if (args[1] === 'view')
  {
    const fields = { number: pr.number, state: pr.state, baseRefName: pr.base,
      headRefName: pr.headRef, headRefOid: pr.head };
    const data = {};
    (option('--json') || '').split(',').forEach(function(field)
    {
      data[field] = fields[field];
    });
    print(data);
  }
  else
  {
    if (state.pushBeforeMerge != null)
    {
      pr.head = state.pushBeforeMerge;
      delete state.pushBeforeMerge;
    }

    if (pr.state !== 'OPEN')
    {
      fail('Pull request #' + pr.number + ' was already ' + pr.state.toLowerCase());
    }

    const match = option('--match-head-commit');

    if (match != null && match !== pr.head)
    {
      fail('GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)');
    }

    if (state.checksPending)
    {
      fail('X Pull request ' + state.repo + '#' + pr.number + ' is not mergeable: the base branch policy prohibits the merge.');
    }

    pr.state = 'MERGED';
    state.merges.push({ number: pr.number, head: pr.head, base: pr.base });
  }
}
else if (args[0] === 'api' && /\/contents\//.test(endpoint()))
{
  const m = /^repos\/([^/]+\/[^/]+)\/contents\/([^?]+)\?ref=(.+)$/.exec(endpoint());

  if (m == null || m[1] !== state.repo)
  {
    fail('fake gh: unexpected api call ' + args.join(' '));
  }

  if (!/^Accept: application\/vnd\.github\.raw(\+json)?$/.test(option('-H') || ''))
  {
    fail('gh: This API returns blobs up to 1 MB in size. The requested blob is too large to fetch via the API (HTTP 403)');
  }

  if (m[2] !== 'shape-search/search-index.json' || state.indexes[m[3]] == null)
  {
    fail('gh: Not Found (HTTP 404)');
  }

  process.stdout.write(state.indexes[m[3]]);
}
else if (args[0] === 'api')
{
  const m = /^repos\/([^/]+\/[^/]+)\/compare\/(.+)\.\.\.([^.]+)$/.exec(endpoint());

  if (m == null || m[1] !== state.repo)
  {
    fail('fake gh: unexpected api call ' + args.join(' '));
  }

  if (state.commits[m[3]] == null)
  {
    fail('gh: Not Found (HTTP 404)');
  }

  print({ status: 'ahead', files: state.commits[m[3]].files });
}
else
{
  fail('fake gh: unexpected command ' + args.join(' '));
}

save();
`;

function runStep(context, world)
{
  const step = readStep(STEP);
  const ran = step.if == null || Boolean(evaluate(step.if.replace(/^\$\{\{(.*)\}\}$/, '$1'), context));

  if (!ran)
  {
    return { ran: false, status: 0, merges: [], calls: [] };
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'index-merge-step-'));

  try
  {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh.cjs'), FAKE_GH);
    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexec "' + process.execPath +
      '" "$(dirname "$0")/gh.cjs" "$@"\n', { mode: 0o755 });
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, JSON.stringify(Object.assign({ repo: REPO, calls: [], merges: [] },
      world, { indexes: indexesFor(world) })));
    const script = path.join(dir, 'step.sh');
    fs.writeFileSync(script, step.run);
    const temp = path.join(dir, 'runner-temp');
    fs.mkdirSync(temp);

    const env = { PATH: bin + path.delimiter + process.env.PATH, HOME: dir, TMPDIR: temp,
      GITHUB_REPOSITORY: REPO, GITHUB_WORKSPACE: ROOT, RUNNER_TEMP: temp, FAKE_GH_STATE: stateFile };

    for (const key of Object.keys(step.env))
    {
      env[key] = interpolate(step.env[key], context);
    }

    // A run step starts in the workspace, the checkout of main.
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script],
      { cwd: ROOT, env: env, encoding: 'utf8' });
    const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return { ran: true, status: result.status, stdout: result.stdout, stderr: result.stderr,
      merges: after.merges, calls: after.calls };
  }
  finally
  {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// What the steps before it leave behind: the local diff found a change, and
// create-pull-request ran with these outputs.
function contextWith(cprOutputs)
{
  return {
    github: { token: 'ghs_fake', repository: REPO, ref_name: 'main', event_name: 'schedule' },
    steps: {
      diff: { outputs: { changed: 'true' }, outcome: 'success', conclusion: 'success' },
      cpr: { outputs: cprOutputs, outcome: 'success', conclusion: 'success' }
    }
  };
}

// A generated index of count shapes, with the fields generate-index.js writes.
function indexOf(count, change)
{
  const entries = [];

  for (let i = 0; i < count; i++)
  {
    entries.push({ style: 'shape=mxgraph.test.s' + i + ';html=1;', w: 50, h: 40,
      title: 'Shape ' + i, tags: 'test shape s' + i, type: 'vertex' });
  }

  if (change != null)
  {
    change(entries);
  }

  return JSON.stringify(entries, null, 2);
}

const MAIN_INDEX = indexOf(1000);

// main's index, and at every head of the world a complete one with two new
// shapes, unless the world gives that head's index itself.
function indexesFor(world)
{
  const indexes = { main: MAIN_INDEX };

  Object.keys(world.commits || {}).forEach(function(sha)
  {
    indexes[sha] = indexOf(1002);
  });

  return Object.assign(indexes, world.indexes);
}

const INDEX_ONLY = { files: [
  { filename: 'shape-search/search-index.json', status: 'modified' },
  { filename: 'shared/icon-table.js', status: 'modified' }] };

function openPr(number, head, base)
{
  return { number: number, headRef: 'update-search-index', base: base || 'main', state: 'OPEN', head: head };
}

function created(number, head)
{
  return { 'pull-request-number': String(number), 'pull-request-operation': 'created',
    'pull-request-head-sha': head, 'pull-request-branch': 'update-search-index' };
}

function describe(result)
{
  return JSON.stringify({ status: result.status, merges: result.merges, calls: result.calls,
    stdout: result.stdout, stderr: result.stderr }, null, 1);
}

test('merges the PR the action created when it changes only the two index files', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const result = runStep(contextWith(created(150, 'a1')),
    { prs: [openPr(150, 'a1')], commits: { a1: INDEX_ONLY } });

  assert.equal(result.status, 0, describe(result));
  assert.deepEqual(result.merges, [{ number: 150, head: 'a1', base: 'main' }], describe(result));
});

test('merges the open PR when the action found its branch already up to date', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const outputs = created(150, 'a1');
  outputs['pull-request-operation'] = 'none';
  const result = runStep(contextWith(outputs),
    { prs: [openPr(150, 'a1')], commits: { a1: INDEX_ONLY } });

  assert.equal(result.status, 0, describe(result));
  assert.deepEqual(result.merges, [{ number: 150, head: 'a1', base: 'main' }], describe(result));
});

test('leaves a PR that changes another file open and fails the step', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const result = runStep(contextWith(created(150, 'b1')),
    { prs: [openPr(150, 'b1')], commits: { b1: { files: INDEX_ONLY.files.concat(
      [{ filename: 'mcp-app-server/src/index.js', status: 'modified' }]) } } });

  assert.notEqual(result.status, 0, describe(result));
  assert.deepEqual(result.merges, [], describe(result));
});

// Codex finding 1: the files were checked in one request and the PR merged in
// another, with no expected head, so a push in between got merged unchecked.
test('does not merge a head pushed to the PR between the file check and the merge', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const result = runStep(contextWith(created(150, 'a1')),
    { prs: [openPr(150, 'a1')], pushBeforeMerge: 'x9', commits: { a1: INDEX_ONLY,
      x9: { files: INDEX_ONLY.files.concat([{ filename: '.github/workflows/publish-tool-server.yml', status: 'modified' }]) } } });

  assert.deepEqual(result.merges.filter(function(merge)
  {
    return merge.head !== 'a1';
  }), [], 'merged a head it never checked: ' + describe(result));
});

// Codex finding 2: the allowlist was a regex (a period matches any character)
// fed through echo, and a rename showed only its new name.
for (const [title, files] of [
  ['a path that differs from an index file only where the pattern has a period',
    [{ filename: 'shape-search/search-index.json', status: 'modified' },
      { filename: 'shared/icon-table_js', status: 'added' }]],
  ['a lone changed file named like an echo option',
    [{ filename: '-n', status: 'added' }]],
  ['a rename of another file onto an index file',
    [{ filename: 'shared/icon-table.js', previous_filename: 'shared/repair-xml.js', status: 'renamed' }]]])
{
  test('does not merge a PR with ' + title, { skip: !HAS_JQ && 'needs jq' }, function()
  {
    const result = runStep(contextWith(created(150, 'f1')),
      { prs: [openPr(150, 'f1')], commits: { f1: { files: files } } });

    assert.deepEqual(result.merges, [], 'merged a PR outside the allowlist: ' + describe(result));
    assert.notEqual(result.status, 0, describe(result));
  });
}

// Codex finding 3: the step ran whenever the local diff changed and looked the
// PR up by branch name, even when the action left no open PR.
test('does not fail when the action closed the PR because main already has the changes', function()
{
  const result = runStep(contextWith({ 'pull-request-operation': 'closed',
    'pull-request-head-sha': 'c0', 'pull-request-branch': 'update-search-index' }),
  { prs: [{ number: 129, headRef: 'update-search-index', base: 'main', state: 'MERGED', head: 'a0' }],
    commits: { a0: INDEX_ONLY } });

  assert.deepEqual(result.merges, [], describe(result));
  assert.equal(result.status, 0, 'a run with nothing to merge failed: ' + describe(result));
});

test('does not merge another PR found by the branch name when the action opened none', function()
{
  const result = runStep(contextWith({ 'pull-request-operation': 'none',
    'pull-request-head-sha': 'c0', 'pull-request-branch': 'update-search-index' }),
  { prs: [openPr(160, 'a1', 'release-1.x')], commits: { a1: INDEX_ONLY } });

  assert.deepEqual(result.merges, [], 'merged a PR the action did not open: ' + describe(result));
});

// Claude's review of #142: the step checked only which files the PR changes,
// never what they hold, while generate-index.js only warns when initPalettes
// throws and writes the shapes it caught so far.
for (const [title, index] of [
  ['far fewer entries than main\'s, as when initPalettes threw partway through',
    indexOf(400)],
  ['text cut off, no valid JSON', indexOf(1002).slice(0, 5000)],
  ['no list of shapes', JSON.stringify({ shapes: JSON.parse(indexOf(1002)) })],
  ['no entries', '[]']].concat(['title', 'tags', 'w', 'h', 'style'].map(function(field)
{
  return ['entries without ' + field, indexOf(1002, function(entries)
  {
    for (let i = 0; i < entries.length; i += 7)
    {
      delete entries[i][field];
    }
  })];
})).concat([
  ['an entry whose w is a string', indexOf(1002, function(entries)
  {
    entries[3].w = '50';
  })],
  ['an entry whose style is empty', indexOf(1002, function(entries)
  {
    entries[3].style = '';
  })],
  ['far more entries without a title than main\'s', indexOf(1002, function(entries)
  {
    entries.forEach(function(entry)
    {
      entry.title = '';
    });
  })]]))
{
  test('does not merge a PR whose index has ' + title, { skip: !HAS_JQ && 'needs jq' }, function()
  {
    const result = runStep(contextWith(created(150, 'a1')),
      { prs: [openPr(150, 'a1')], commits: { a1: INDEX_ONLY }, indexes: { a1: index } });

    assert.deepEqual(result.merges, [], 'merged a broken index: ' + describe(result));
    assert.notEqual(result.status, 0, describe(result));
    assert.match(result.stdout + result.stderr, /Index check: /, 'failed without saying why: ' + describe(result));
  });
}

test('merges a PR whose index lost a few entries, as a release that drops some shapes', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const result = runStep(contextWith(created(150, 'a1')),
    { prs: [openPr(150, 'a1')], commits: { a1: INDEX_ONLY }, indexes: { a1: indexOf(960) } });

  assert.equal(result.status, 0, describe(result));
  assert.deepEqual(result.merges, [{ number: 150, head: 'a1', base: 'main' }], describe(result));
});

test('checks the index at the head it merges, not at the branch', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const result = runStep(contextWith(created(150, 'a1')),
    { prs: [openPr(150, 'a1')], commits: { a1: INDEX_ONLY } });
  const fetched = result.calls.filter(function(args)
  {
    return args[0] === 'api' && args.some(function(arg)
    {
      return /\/contents\//.test(arg);
    });
  }).map(function(args)
  {
    return args[args.length - 1].replace(/^.*\?ref=/, '');
  });

  assert.equal(result.status, 0, describe(result));
  assert.deepEqual(fetched.sort(), ['a1', 'main'], describe(result));
});

// main refuses the merge until the PR's checks have run, so somebody merges it
// later, when another run may have pushed a newer head to the same branch.
test('a refused merge names the command that merges only the head it checked', { skip: !HAS_JQ && 'needs jq' }, function()
{
  const result = runStep(contextWith(created(150, 'a1')),
    { prs: [openPr(150, 'a1')], checksPending: true, commits: { a1: INDEX_ONLY } });

  assert.notEqual(result.status, 0, describe(result));
  assert.deepEqual(result.merges, [], describe(result));

  const command = /gh pr merge .*/.exec(result.stdout);

  assert.ok(command != null, 'no command to merge the checked head by hand: ' + describe(result));
  assert.equal(command[0], 'gh pr merge 150 --repo ' + REPO + ' --squash --delete-branch --match-head-commit a1');
});

test('a PR that fails a check gets no command to merge it', { skip: !HAS_JQ && 'needs jq' }, function()
{
  for (const world of [
    { commits: { b1: { files: [{ filename: 'package.json', status: 'modified' }] } } },
    { commits: { b1: INDEX_ONLY }, indexes: { b1: '[]' } }])
  {
    const result = runStep(contextWith(created(150, 'b1')),
      Object.assign({ prs: [openPr(150, 'b1')], checksPending: true }, world));

    assert.notEqual(result.status, 0, describe(result));
    assert.doesNotMatch(result.stdout + result.stderr, /gh pr merge/, describe(result));
  }
});

test('the docs merge the index PR by hand only at the head that was checked', function()
{
  const agents = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
  const rule = agents.split('\n').find(function(line)
  {
    return line.startsWith('- **Automated:**');
  });

  assert.match(rule, /--match-head-commit/);
});
