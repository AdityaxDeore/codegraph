/**
 * Kernel↔wasm CFML extraction parity (milestone 1 of the all-Rust engine).
 *
 * CFML files go through the CFML extractor (cfml-extractor.ts), which reads
 * the tag-based markup itself and hands four kinds of part to a grammar: a
 * bare-script file whole, each `<cfscript>` body and the tag expressions as
 * `cfscript`, each `<cfquery>` body as `cfquery`. Those parts reach the native
 * walker (codegraph-kernel/src/cfscript.rs) through `extractWithGrammar`, as an
 * Objective-C++ file's parts do.
 *
 * This suite asserts, full objects in emission order:
 * - the walker against the wasm TreeSitterExtractor on the checked-in torture
 *   fixtures (torture.cfc, torture.cfs, torture-interface.cfc: every
 *   reference branch a cfscript part exercises, including the JS-shaped
 *   corners extractVariable reaches) and on every `<cfquery>` body of the
 *   tag-based fixtures, plus CRLF and BOM variants derived in memory;
 * - the engine path (extractFromSource) of every CFML fixture, kernel arm
 *   against kernel off, with the kernel calls counted so a kernel that defers
 *   every part cannot pass;
 * - the defer pin, the one-slot defer memo across the parts of one file, the
 *   parse worker's fast path stepping aside for `.cfs`, the default routing,
 *   and an indexed project (the worker path).
 *
 * The full-repo sweeps live in scripts/kernel-parity.mjs (fw1 / coldbox /
 * Preside / cfwheels / farcry for the §5 gate). Skips when no kernel binary is
 * staged; CODEGRAPH_KERNEL_EXPECT=1 turns that into a failure (kernel-scaffold).
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { TreeSitterExtractor } from '../src/extraction/tree-sitter';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, kernelRoutes, tryKernelExtract, tryKernelExtractRaw, resetKernelForTests } from '../src/extraction/kernel';
import type { ExtractionResult } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'kernel-parity');
const CFML_FIXTURES = ['torture.cfc', 'torture.cfs', 'torture-interface.cfc', 'torture-tags.cfc', 'torture-template.cfm'];

/** Full objects, ORDER kept: emission order is DB rowid order downstream. */
function canon(result: ExtractionResult): { nodes: string[]; edges: string[]; refs: string[]; errors: string[] } {
  const sorted = (o: object) => JSON.stringify(o, Object.keys(o).sort());
  return {
    nodes: result.nodes.map(({ updatedAt: _u, ...n }) => sorted(n)),
    edges: result.edges.map(sorted),
    refs: result.unresolvedReferences.map(sorted),
    errors: result.errors.map(sorted),
  };
}

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;
let savedEnv: Record<string, string | undefined>;

/**
 * A tag-based component, written here rather than under fixtures/: its
 * component-level <cfscript> function is re-kinded function → method by the
 * CFML extractor after its id is made (a reference quirk, kept on both arms;
 * cfml checklist), which node-id-kind.test.ts — it indexes fixtures/ whole —
 * forbids.
 */
const TAGS_CFC = [
  "<cfcomponent extends=\"base.Service\" implements=\"IOne,ITwo\" output=\"false\">",
  "",
  "\t<cfset variables.cache = createObject(\"component\", \"cache.Store\").init()>",
  "\t<cfset init()>",
  "",
  "\t<cfscript>",
  "\t\t// configure doc",
  "\t\tfunction configure() {",
  "\t\t\tsettings = getSettings();",
  "\t\t\tinclude \"config/extra.cfm\";",
  "\t\t}",
  "\t\tvar localVar = helper();",
  "\t\tvariables.x = new models.Thing();",
  "\t\tcomponent { function nestedInScript() { nested(); } }",
  "\t</cfscript>",
  "",
  "\t<cffunction name=\"getUsers\" access=\"public\" returntype=\"query\">",
  "\t\t<cfargument name=\"active\" type=\"boolean\" default=\"true\">",
  "\t\t<cfset var q = \"\">",
  "\t\t<cfif arguments.active AND isValid(\"boolean\", arguments.active)>",
  "\t\t\t<cfquery name=\"q\" datasource=\"#getDsn()#\">",
  "\t\t\t\tSELECT id, name",
  "\t\t\t\tFROM users",
  "\t\t\t\tWHERE active = <cfqueryparam value=\"#arguments.active#\" cfsqltype=\"cf_sql_bit\">",
  "\t\t\t\tAND name LIKE '#lcase(arguments.prefix)#%'",
  "\t\t\t\t<cfif len(arguments.role)>AND role = '#trim(arguments.role)#'</cfif>",
  "\t\t\t</cfquery>",
  "\t\t<cfelseif hasCache()>",
  "\t\t\t<cfreturn getCached().fetch()>",
  "\t\t</cfif>",
  "\t\t<cfloop condition=\"hasNext()\">",
  "\t\t\t<cfset doNext()>",
  "\t\t</cfloop>",
  "\t\t<cfinclude template=\"views/row.cfm\">",
  "\t\t<cfscript>",
  "\t\t\tfor ( var row in q ) {",
  "\t\t\t\tprocess( row );",
  "\t\t\t}",
  "\t\t\tlocal.svc = new models.Svc();",
  "\t\t\tvariables.dao.save( row );",
  "\t\t</cfscript>",
  "\t\t<cfreturn q>",
  "\t</cffunction>",
  "",
  "\t<cffunction name=\"broken\" access=\"private\">",
  "\t\t<cfscript>",
  "\t\t\tvar x = ;",
  "\t\t</cfscript>",
  "\t\t<cfquery name=\"q2\">",
  "\t\t\tSELECT * FROM t WHERE x = #getX(#",
  "\t\t</cfquery>",
  "\t\t<cfset afterBroken()>",
  "\t</cffunction>",
  "",
  "\t<cffunction name=unquoted access=package>",
  "\t\t<cfset unq()>",
  "\t</cffunction>",
  "",
  "</cfcomponent>",
].join('\n') + '\n';

const read = (name: string): string =>
  name === 'torture-tags.cfc' ? TAGS_CFC : fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8');

/** The `<cfquery>` bodies of a tag-based file, as the CFML extractor cuts them. */
function queryBodies(source: string): string[] {
  const out: string[] = [];
  const re = /<cfquery\b[^>]*>([\s\S]*?)<\/cfquery>/gi;
  for (let m = re.exec(source); m; m = re.exec(source)) out.push(m[1]!);
  return out;
}

/** Count the kernel's calls per language while `f` runs. */
function countingKernelCalls<T>(f: (calls: { language: string; deferred: boolean }[]) => T): T {
  const kernel = getKernel();
  expect(kernel).not.toBeNull();
  const calls: { language: string; deferred: boolean }[] = [];
  const extractFile = kernel!.extractFile.bind(kernel);
  kernel!.extractFile = ((filePath: string, content: string, language: string, budget?: number) => {
    const call = { language, deferred: false };
    calls.push(call);
    try {
      return extractFile(filePath, content, language, budget);
    } catch (err) {
      if (String(err instanceof Error ? err.message : err).includes('defer:')) call.deferred = true;
      throw err;
    }
  }) as typeof kernel.extractFile;
  try {
    return f(calls);
  } finally {
    kernel!.extractFile = extractFile;
  }
}

describe.skipIf(!kernelBuilt)('kernel CFML (cfscript / cfquery) extraction parity', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  /** The walker against the wasm extractor on one part. */
  function assertPartParity(filePath: string, source: string, language: 'cfscript' | 'cfquery', minNodes = 1): ExtractionResult {
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    const viaKernel = tryKernelExtract(filePath, source, language);
    expect(viaKernel, `kernel extraction failed for ${filePath}`).not.toBeNull();
    const viaWasm = new TreeSitterExtractor(filePath, source, language).extract();
    const k = canon(viaKernel!);
    const w = canon(viaWasm);
    expect(k.nodes, `${filePath}: nodes`).toEqual(w.nodes);
    expect(k.edges, `${filePath}: edges`).toEqual(w.edges);
    expect(k.refs, `${filePath}: refs`).toEqual(w.refs);
    expect(k.errors, `${filePath}: errors`).toEqual(w.errors);
    expect(viaWasm.nodes.length).toBeGreaterThanOrEqual(minNodes);
    return viaKernel!;
  }

  /** The engine path (extractFromSource) with the kernel on and off. */
  function assertEngineParity(filePath: string, source: string): { result: ExtractionResult; calls: { language: string; deferred: boolean }[] } {
    return countingKernelCalls((calls) => {
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      delete process.env.CODEGRAPH_KERNEL;
      const viaKernel = extractFromSource(filePath, source);
      const made = [...calls];
      process.env.CODEGRAPH_KERNEL = '0';
      const viaWasm = extractFromSource(filePath, source);
      delete process.env.CODEGRAPH_KERNEL;
      expect(calls.length, `${filePath}: no kernel call with the kernel off`).toBe(made.length);
      expect(canon(viaKernel), filePath).toEqual(canon(viaWasm));
      return { result: viaKernel, calls: made };
    });
  }

  it('torture.cfc: a bare-script component — properties, imports, includes, calls, receivers, constructions', () => {
    const result = assertPartParity('fixtures/torture.cfc', read('torture.cfc'), 'cfscript', 25);
    const node = (kind: string, name: string) => result.nodes.find((n) => n.kind === kind && n.name === name);
    const refs = result.unresolvedReferences.map((r) => `${r.referenceKind} ${r.referenceName} ${r.line}:${r.column}`);
    // The component has no name in source: `<anonymous>`, renamed by the CFML extractor.
    expect(node('class', '<anonymous>')?.docstring).toBe('A torture component for the cfscript kernel walker.\n@author nobody');
    // `implements` is split on commas, JS-trimmed, empties dropped; every ref sits at the value.
    expect(refs.filter((r) => r.startsWith('implements'))).toEqual(['implements IFoo 5:59', 'implements IBar 5:59', 'implements IBaz 5:59']);
    // The attribute form of `property` mints nothing; a type that is a path
    // (or a comment) leads the signature.
    expect(node('property', 'userDAO')).toBeUndefined();
    expect(node('property', 'cache')?.signature).toBe('models.Cache cache');
    expect(node('property', 'count')?.signature).toBe('/* typed */ count');
    expect(node('property', 'title')?.isStatic).toBe(false);
    // `import a.b.*` drops the star; includes and cfinclude are imports, a
    // runtime-built template none.
    expect(node('import', 'com.foo')).toBeTruthy();
    expect(refs).toContain('imports views/attr.cfm 36:2');
    expect(refs).toContain('imports views/first.cfm 39:2');
    expect(refs.some((r) => r.includes('#'))).toBe(false);
    // Visibility from access_type; `static`/`final` are passed over.
    expect(node('method', 'pkg')?.visibility).toBe('internal');
    expect(node('method', 'rem')?.visibility).toBe('public');
    expect(node('method', 'makeOne')?.visibility).toBeUndefined();
    expect(node('method', 'fin')?.visibility).toBe('private');
    // createObject: an instantiation of a component written out, else a call.
    expect(refs).toContain('instantiates models.Named 32:10');
    expect(refs).toContain('calls models.Other().init 30:10');
    expect(refs).toContain('calls createObject 31:10');
    // Receivers: a CFML scope keeps one more segment, deeper chains the bare name.
    expect(refs).toContain('calls ARGUMENTS.svc.load 48:2');
    expect(refs).toContain('calls c 51:2');
    expect(refs).toContain('calls models.Paren().go 52:2');
    // `new component { … }` names its body; a nested named function is the method's.
    expect(refs).toContain('instantiates { function anon() { anonCall(); } } 82:9');
    expect(node('function', 'anon')?.qualifiedName).toBe('<anonymous>::doPrivate::anon');
    // Methods of an object literal at component scope are the component's, decorators included.
    expect(node('method', 'load2')).toBeTruthy();
    expect(refs).toContain('decorates cached 22:25');
    expect(refs).toContain('decorates c 22:71');
    // Non-ASCII names and UTF-16 columns.
    expect(refs).toContain('calls smile😀 91:22');
    expect(refs).toContain('calls café 92:25');
  });

  it('torture.cfs: a top-level script — the JavaScript-shaped corners of extractVariable', () => {
    const result = assertPartParity('fixtures/torture.cfs', read('torture.cfs'), 'cfscript', 30);
    const node = (kind: string, name: string) => result.nodes.find((n) => n.kind === kind && n.name === name);
    // React wrapper components, Vuex collections, a Pinia setup body, RTK endpoints.
    expect(node('component', 'Button')).toBeTruthy();
    expect(node('component', 'Styled')).toBeTruthy();
    expect(node('variable', 'Plain')).toBeTruthy();
    expect(node('function', 'go2')?.docstring).toBe('go2 doc');
    expect(node('function', 'rm')?.docstring).toBe('rm doc');
    expect(node('function', 'getY')?.signature).toBe('( arg )');
    // A config-only endpoint spans its builder call, its signature cut at 80
    // units without splitting a surrogate pair.
    expect(node('function', 'getZ')?.signature).toBe(`build.query( makeQuery( "${'😀'.repeat(27)}`);
    // The 100-unit initializer cut never splits a pair either.
    expect(node('variable', 'long1')?.signature).toBe(`= "${'a'.repeat(98)}...`);
    expect(node('variable', 'long2')?.signature).toBe(`= "${'a'.repeat(99)}...`);
    // A function value is named by its declarator, and carries the declaration's docstring.
    expect(node('function', 'fn')?.docstring).toBe('doc for fn');
    expect(node('function', 'single')?.signature).toBeUndefined();
    // An anonymous function assigned to a name is no node (commonJsExportName is JS-only).
    expect(result.nodes.some((n) => n.name === 'x' || n.name === 'y')).toBe(false);
  });

  it('torture-interface.cfc: an interface, bodiless functions', () => {
    const result = assertPartParity('fixtures/torture-interface.cfc', read('torture-interface.cfc'), 'cfscript', 4);
    expect(result.nodes.find((n) => n.kind === 'interface')?.docstring).toBe('An interface.');
    expect(result.nodes.find((n) => n.name === 'getOne')?.docstring).toBe('get one');
  });

  it('every <cfquery> body of the tag-based fixtures (cfquery)', () => {
    let calls = 0;
    for (const name of ['torture-tags.cfc', 'torture-template.cfm']) {
      for (const [i, body] of queryBodies(read(name)).entries()) {
        process.env.CODEGRAPH_KERNEL_LANGS = 'all';
        delete process.env.CODEGRAPH_KERNEL;
        if (tryKernelExtract(`fixtures/${name}`, body, 'cfquery') === null) continue; // the broken one
        const result = assertPartParity(`fixtures/${name}#${i}`, body, 'cfquery');
        calls += result.unresolvedReferences.length;
      }
    }
    expect(calls).toBeGreaterThanOrEqual(5);
  });

  // CRLF and BOM variants — the shapes Windows checkouts and editors give.
  // Derived in memory so nothing can normalize them away.
  it.each(['torture.cfc', 'torture.cfs', 'torture-interface.cfc'])('%s CRLF and BOM parity', (name) => {
    const crlf = read(name).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
    assertPartParity(`fixtures/${name} (crlf)`, crlf, 'cfscript', 4);
    assertPartParity(`fixtures/${name} (bom)`, '﻿' + read(name), 'cfscript', 4);
  });

  it('docstrings keep JavaScript whitespace semantics', () => {
    // U+0085 is whitespace to Rust, not to JavaScript; U+FEFF is the reverse.
    const source = [
      '// nel at the end\u0085',
      'function withNel() { return 1; }',
      '//﻿bom after the slashes',
      'function withBom() { return 2; }',
      '/*   line separator   */',
      'function withLs() { return 3; }',
      '',
    ].join('\n');
    assertPartParity('fixtures/whitespace.cfs', source, 'cfscript', 4);
  });

  it.each(CFML_FIXTURES)('%s: the engine path is the same with the kernel on and off', (name) => {
    const { calls } = assertEngineParity(`fixtures/${name}`, read(name));
    expect(calls.length, `${name}: parts reach the kernel`).toBeGreaterThan(0);
    expect(calls.some((c) => !c.deferred), `${name}: not every part deferred`).toBe(true);
  });

  it('a tag-based file sends its <cfscript> bodies, tag expressions and <cfquery> bodies to the kernel', () => {
    const { result, calls } = assertEngineParity('fixtures/torture-tags.cfc', read('torture-tags.cfc'));
    // Three <cfscript> bodies (one broken), two <cfquery> bodies (one broken),
    // the tag expressions once.
    expect(calls.map((c) => `${c.language}${c.deferred ? ' deferred' : ''}`)).toEqual([
      'cfscript',
      'cfquery',
      'cfscript',
      'cfscript deferred',
      'cfquery deferred',
      'cfscript',
    ]);
    // The stitched result: a component-level <cfscript> function is a method
    // under the component, a body's calls are the function's.
    const configure = result.nodes.find((n) => n.name === 'configure');
    expect(configure?.kind).toBe('method');
    expect(configure?.qualifiedName).toBe('torture-tags::configure');
    expect(configure?.language).toBe('cfml');
    const getUsers = result.nodes.find((n) => n.name === 'getUsers');
    const fromGetUsers = result.unresolvedReferences.filter((r) => r.fromNodeId === getUsers?.id).map((r) => r.referenceName);
    expect(fromGetUsers).toEqual(expect.arrayContaining(['lcase', 'trim', 'process', 'variables.dao.save', 'getDsn', 'hasNext']));
    // The broken <cfquery> is recorded as a block that failed to parse.
    expect(result.errors.map((e) => e.code)).toContain('partial_parse');
  });

  it('files with parse errors defer to the wasm extractor; the engine path is unchanged', () => {
    const broken = 'component {\n  function a() { var x = ; }\n  function b() { ok(); }\n}\n';
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    // (Another path: the one-slot defer memo would answer the engine's call.)
    expect(tryKernelExtract('src/Direct.cfc', broken, 'cfscript')).toBeNull();
    const { result, calls } = assertEngineParity('src/Broken.cfc', broken);
    expect(calls).toEqual([{ language: 'cfscript', deferred: true }]);
    expect(result.nodes.some((n) => n.kind === 'class' && n.name === 'Broken')).toBe(true);
  });

  it("one file's parts: a deferred part does not keep the next one from the kernel", () => {
    // Two <cfscript> bodies, the first broken. The one-slot defer memo is keyed
    // by path, text and language: the second body (another text) still goes
    // to the kernel; a third identical to the broken one is not sent again.
    const source = [
      '<cfcomponent>',
      '<cfscript>var x = ;</cfscript>',
      '<cfscript>function good() { fine(); }</cfscript>',
      '<cfscript>var x = ;</cfscript>',
      '</cfcomponent>',
      '',
    ].join('\n');
    const { result, calls } = assertEngineParity('src/Parts.cfc', source);
    expect(calls).toEqual([
      { language: 'cfscript', deferred: true },
      { language: 'cfscript', deferred: false },
    ]);
    expect(result.nodes.find((n) => n.name === 'good')?.kind).toBe('method');
  });

  it("the parse worker's undecoded fast path steps aside for a .cfs file", () => {
    // Read whole, a `.cfs` file would skip the CFML extractor (its component
    // named after the file). The worker hands it to extractFromSource
    // instead (parse-worker.ts); the raw entry point reads what it is given.
    const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'extraction', 'parse-worker.ts'), 'utf8');
    expect(worker).toMatch(/language !== 'cfscript'/);
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    delete process.env.CODEGRAPH_KERNEL;
    expect(tryKernelExtractRaw('fixtures/torture.cfs', read('torture.cfs'), 'cfscript')).not.toBeNull();
    // A `.cfc`/`.cfm` file is language `cfml`, which the kernel does not take.
    expect(kernelRoutes('cfml' as never)).toBe(false);
  });

  it('cfscript and cfquery are routed by default', () => {
    delete process.env.CODEGRAPH_KERNEL;
    delete process.env.CODEGRAPH_KERNEL_LANGS;
    expect(kernelRoutes('cfscript')).toBe(true);
    expect(kernelRoutes('cfquery')).toBe(true);
    const { calls } = assertEngineParity('fixtures/torture-template.cfm', read('torture-template.cfm'));
    expect(calls.map((c) => c.language)).toEqual(expect.arrayContaining(['cfscript', 'cfquery']));
  });

  it('an indexed project holds the same CFML graph on both arms (the worker path)', async () => {
    const files: Record<string, string> = Object.fromEntries(CFML_FIXTURES.map((n) => [n, read(n)]));
    const graphOf = async (kernelOff: boolean): Promise<string[]> => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-cfml-index-'));
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
      if (kernelOff) {
        process.env.CODEGRAPH_KERNEL = '0';
        delete process.env.CODEGRAPH_KERNEL_LANGS;
      } else {
        delete process.env.CODEGRAPH_KERNEL;
        process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      }
      const cg = await CodeGraph.init(dir);
      try {
        await cg.indexAll();
        const lines: string[] = [];
        for (const name of Object.keys(files).sort()) {
          const nodes = cg.getNodesInFile(name);
          for (const n of nodes) {
            lines.push(`${n.id} ${n.kind} ${n.qualifiedName} ${n.startLine}:${n.startColumn}-${n.endLine}:${n.endColumn} ${n.language} ${n.signature ?? ''} ${n.docstring ?? ''}`);
          }
          for (const e of cg.getOutgoingEdgesFrom(nodes.map((n) => n.id))) {
            lines.push(`edge ${e.source} ${e.kind} ${e.target}`);
          }
        }
        return lines.sort();
      } finally {
        cg.destroy();
        delete process.env.CODEGRAPH_KERNEL;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const viaKernel = await graphOf(false);
    const viaWasm = await graphOf(true);
    expect(viaKernel).toEqual(viaWasm);
    // The `.cfs` file's component is named after the file on both arms.
    expect(viaKernel.some((l) => / class torture\.cfs::torture /.test(l) || / class torture /.test(l))).toBe(true);
  }, 120_000);
});
