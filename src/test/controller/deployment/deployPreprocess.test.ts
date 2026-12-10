import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from '../../harness';
import {
    describeUnreachableLibraryFiles,
    ensureTrailingNewline,
    isPreprocessActive,
    preprocessUndefinedSymbolHint,
    resolvePreprocessOptions,
    rewriteGprWithout,
} from '../../../controller/deployment/deployPreprocess';
import { adviseUnreachableLibraryFiles, preparePreprocess, preprocessStageDir } from '../../../controller/deployment/deployPreprocessStage';
import type { DeployContext } from '../../../controller/deployment/deployContext';
import type { DeployProjectInfo } from '../../../controller/deployment/deployPrecheck';
import type { DeployTarget } from '../../../controller/deployment/deployTargetStage';
import { emptyDeployResult } from '../../../controller/deployment/deployTypes';
import { parseGpr } from '../../../controller/protocol/responseParser';
import { normalizePathKey } from '../../../util/pathKey';

test('deployPreprocess: 설정 해석 — 공통 < projects.<이름>(대소문자 무시) < 호출 인자, keepFiles 는 합침, false 는 끔', () => {
    const setting = {
        stripComments: true,
        keepFiles: ['Net_Log'],
        projects: { app: { excludeUnreachableLibraryFiles: true, keepFiles: ['FTL', 'net_log'] } },
    };
    const app = resolvePreprocessOptions(setting, 'App');
    assert.deepStrictEqual(app, { stripComments: true, trimWhitespace: false, excludeUnreachableLibraryFiles: true, removeUnusedMembers: false, keepFiles: ['Net_Log', 'FTL'] });
    const other = resolvePreprocessOptions(setting, 'Other', { trimWhitespace: true, stripComments: false });
    assert.deepStrictEqual(other, { stripComments: false, trimWhitespace: true, excludeUnreachableLibraryFiles: false, removeUnusedMembers: false, keepFiles: ['Net_Log'] });
    assert.strictEqual(isPreprocessActive(resolvePreprocessOptions(setting, 'App', false)), false);
    assert.strictEqual(isPreprocessActive(resolvePreprocessOptions(undefined, 'App')), false);
    assert.strictEqual(isPreprocessActive(resolvePreprocessOptions({ stripComments: 'yes', projects: [] }, 'App')), false, '모르는 모양은 무시');
});

test('deployPreprocess: .gpr 고쳐 쓰기 — 제외 파일의 ProjectSource 줄만 빼고 줄바꿈·끝 개행 유지', () => {
    const gpr = path.resolve('/ws/projects/PaL/Project.gpr');
    const text = 'ProjectName="PaL"\r\nProjectSource="Core\\Parse.gpl"\r\nProjectSource="Net/Client.gpl"\r\nProjectEnd\r\n';
    const out = rewriteGprWithout(gpr, text, new Set([normalizePathKey(path.resolve('/ws/projects/PaL/net/client.GPL'))]));
    assert.strictEqual(out, 'ProjectName="PaL"\r\nProjectSource="Core\\Parse.gpl"\r\nProjectEnd\r\n');
    assert.strictEqual(rewriteGprWithout(gpr, text, new Set()), undefined);
});

test('deployPreprocess: -729 안내 — 이름을 선언한 제외 파일을 짚고, 모르면 일반 안내, 제외가 없으면 없음', () => {
    const excluded = [{ remotePath: '/GPL/PaL/Net_Client.gpl', declared: ['ntc', 'connect'] }];
    assert.match(preprocessUndefinedSymbolHint('*Undefined symbol* NTC', excluded)!, /Net_Client\.gpl/);
    assert.match(preprocessUndefinedSymbolHint('*Undefined symbol* result', excluded)!, /1개를 뺐습니다/);
    assert.strictEqual(preprocessUndefinedSymbolHint('*Undefined symbol* NTC', []), undefined);
});

/** projects/App(ProjectStart, ProjectLibrary="PaL") + projects/PaL(라이브러리 4파일) 을 임시 폴더에 만든다. */
function makeWorkspace(): { projects: string; app: string; pal: string } {
    const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'gpl-pre-'));
    const app = path.join(projects, 'App');
    const pal = path.join(projects, 'PaL');
    fs.mkdirSync(app); fs.mkdirSync(pal); fs.mkdirSync(path.join(app, '.vscode'));
    const w = (file: string, text: string): void => fs.writeFileSync(file, text);
    w(path.join(app, 'Project.gpr'), 'ProjectName="App"\r\nProjectStart="Main"\r\nProjectSource="App.gpl"\r\nProjectLibrary="PaL"\r\nProjectEnd\r\n');
    w(path.join(app, 'App.gpl'), "' 앱 진입점\r\nModule App\r\n    Public Sub Main() ' 시작\r\n        PRA.ParseLine(\"x\")\r\n        Dim t As New Thread(\"FLR.RecorderLoop\", 1)\r\n    End Sub\r\nEnd Module\r\n");
    w(path.join(app, '.vscode', 'settings.json'), '{}');
    w(path.join(pal, 'Project.gpr'), 'ProjectName="PaL"\r\nProjectSource="Core_Parse.gpl"\r\nProjectSource="Flow_Recorder.gpl"\r\nProjectSource="Net_Client.gpl"\r\nProjectSource="Frame_Tool.gpl"\r\nProjectEnd\r\n');
    w(path.join(pal, 'Core_Parse.gpl'), 'Module PRA\r\n    Public Sub ParseLine(s As String) \' 파서\r\n    End Sub\r\nEnd Module\r\n');
    w(path.join(pal, 'Flow_Recorder.gpl'), 'Module FLR\r\n    Public Sub RecorderLoop()\r\n    End Sub\r\nEnd Module\r\n');
    w(path.join(pal, 'Net_Client.gpl'), 'Module NTC\r\n    Public Sub Connect()\r\n    End Sub\r\nEnd Module\r\n');
    w(path.join(pal, 'Frame_Tool.gpl'), 'Module FTL\r\n    Public Sub Offset()\r\n    End Sub\r\nEnd Module\r\n');
    w(path.join(pal, 'data.csv'), 'a,b\r\n');
    return { projects, app, pal };
}

function fakeContext(projectDir: string, setting: unknown, ip: string): DeployContext {
    const result = emptyDeployResult();
    return {
        options: { projectDir },
        cfg: { ip },
        result,
        pushTrace: (line: string) => result.trace.push(line),
        host: { readSourceExtensionsSetting: () => undefined, readPreprocessSetting: () => setting },
    } as unknown as DeployContext;
}

test('deployPreprocessStage: 사본에 주석 제거·미사용 제외·라이브러리 .gpr 고쳐 쓰기, 워크스페이스는 그대로', () => {
    const ws = makeWorkspace();
    const ip = '10.250.0.1';
    try {
        const gprPath = path.join(ws.app, 'Project.gpr');
        const gprText = fs.readFileSync(gprPath, 'utf8');
        const project: DeployProjectInfo = { gprPath, gprText, gprInfo: parseGpr(gprText), folderName: 'App', projectName: 'App' };
        const target = {
            directActive: true,
            ftpProjectDir: '/GPL/App',
            libraryPlan: { uploads: [{ raw: 'PaL', localDir: ws.pal, remoteDir: '/GPL/PaL' }], covered: [], embedded: [], skipped: [], unresolved: [] },
        } as unknown as DeployTarget;
        const ctx = fakeContext(ws.app, { projects: { App: { stripComments: true, excludeUnreachableLibraryFiles: true, keepFiles: ['FTL'] } } }, ip);
        const before = fs.readFileSync(path.join(ws.app, 'App.gpl'), 'utf8');

        const prepared = preparePreprocess(ctx, project, target)!;
        assert.ok(prepared, '사본을 만든다');
        const appStage = prepared.uploadDirFor(ws.app);
        const palStage = prepared.uploadDirFor(ws.pal);
        assert.strictEqual(appStage, preprocessStageDir(ip, '/GPL/App'));
        assert.ok(!normalizePathKey(appStage).startsWith(normalizePathKey(ws.projects)), '사본은 워크스페이스 밖');

        const stagedApp = fs.readFileSync(path.join(appStage, 'App.gpl'), 'utf8');
        assert.strictEqual(stagedApp, '\r\nModule App\r\n    Public Sub Main()\r\n        PRA.ParseLine("x")\r\n        Dim t As New Thread("FLR.RecorderLoop", 1)\r\n    End Sub\r\nEnd Module\r\n');
        assert.strictEqual(stagedApp.split('\r\n').length, before.split('\r\n').length, '줄 수 유지');
        assert.ok(!fs.existsSync(path.join(appStage, '.vscode')), '점 폴더는 올리지 않는다(ftpClient 와 같은 규칙)');

        // 닿는 파일: PRA(코드)·FLR(문자열 진입점)·FTL(keepFiles). 빠지는 파일: NTC.
        assert.ok(!fs.existsSync(path.join(palStage, 'Net_Client.gpl')));
        for (const f of ['Core_Parse.gpl', 'Flow_Recorder.gpl', 'Frame_Tool.gpl', 'data.csv']) {
            assert.ok(fs.existsSync(path.join(palStage, f)), f);
        }
        assert.strictEqual(fs.readFileSync(path.join(palStage, 'Project.gpr'), 'utf8'),
            'ProjectName="PaL"\r\nProjectSource="Core_Parse.gpl"\r\nProjectSource="Flow_Recorder.gpl"\r\nProjectSource="Frame_Tool.gpl"\r\nProjectEnd\r\n');

        const s = ctx.result.preprocess!;
        assert.strictEqual(s.applied, true);
        assert.deepStrictEqual(s.excluded.map(e => e.remotePath), ['/GPL/PaL/Net_Client.gpl']);
        assert.deepStrictEqual(s.rewrittenGpr, ['/GPL/PaL/Project.gpr']);
        assert.ok(s.savedBytes > 0 && s.sourceBytesAfter < s.sourceBytesBefore);
        assert.ok(prepared.isExcludedRemote('/gpl/pal/net_client.gpl'));

        // 예전 업로드로 남은 제외 파일 — 동기화 기록에 있는 것만 지울 대상.
        const refs = prepared.staleExcludedRefs('/GPL/PaL', { 'net_client.gpl': { size: 1, sha1: '' }, 'core_parse.gpl': { size: 1, sha1: '' } });
        assert.deepStrictEqual(refs, [{ remotePath: '/GPL/PaL/Net_Client.gpl', relativePath: 'net_client.gpl' }]);
        assert.deepStrictEqual(prepared.staleExcludedRefs('/GPL/PaL', {}), []);

        // 증적: 원본을 같은 규칙으로 전처리한 지문 = 사본 지문, 제외 파일은 없음.
        const snap = prepared.snapshot(ws.pal);
        assert.ok(!('Net_Client.gpl' in snap));
        assert.strictEqual(snap['Project.gpr'].size, fs.statSync(path.join(palStage, 'Project.gpr')).size);

        assert.strictEqual(fs.readFileSync(path.join(ws.app, 'App.gpl'), 'utf8'), before, '원본은 그대로');
        assert.ok(fs.readFileSync(path.join(ws.pal, 'Project.gpr'), 'utf8').includes('Net_Client.gpl'), '로컬 .gpr 그대로');
    } finally {
        fs.rmSync(ws.projects, { recursive: true, force: true });
        fs.rmSync(preprocessStageDir(ip, ''), { recursive: true, force: true });
    }
});

test('deployPreprocessStage: 꺼져 있으면 아무 기록도 없고, 클래식 경로는 원본을 올린다고 남긴다', () => {
    const ws = makeWorkspace();
    try {
        const gprPath = path.join(ws.app, 'Project.gpr');
        const gprText = fs.readFileSync(gprPath, 'utf8');
        const project: DeployProjectInfo = { gprPath, gprText, gprInfo: parseGpr(gprText), folderName: 'App', projectName: 'App' };
        const off = fakeContext(ws.app, {}, '10.250.0.2');
        assert.strictEqual(preparePreprocess(off, project, { directActive: true, ftpProjectDir: '/GPL/App' } as DeployTarget), undefined);
        assert.strictEqual(off.result.preprocess, undefined);

        const classic = fakeContext(ws.app, { stripComments: true }, '10.250.0.2');
        assert.strictEqual(preparePreprocess(classic, project, { directActive: false, ftpProjectDir: '/flash/projects/App' } as DeployTarget), undefined);
        assert.strictEqual(classic.result.preprocess?.applied, false);
        assert.match(classic.result.preprocess!.note!, /클래식/);
    } finally {
        fs.rmSync(ws.projects, { recursive: true, force: true });
    }
});

test('deployPreprocessStage: removeUnusedMembers — 라이브러리 안의 안 쓰는 선언을 빈 줄로(줄 수 유지), 앱 파일은 그대로, -729 안내에 선언이 잡힌다', () => {
    const ws = makeWorkspace();
    const ip = '10.250.0.3';
    try {
        fs.writeFileSync(path.join(ws.pal, 'Core_Parse.gpl'),
            'Module PRA\r\n    Public Sub ParseLine(s As String)\r\n    End Sub\r\n    Public Sub Dead()\r\n        Dim x As Integer\r\n    End Sub\r\nEnd Module\r\n');
        const gprPath = path.join(ws.app, 'Project.gpr');
        const gprText = fs.readFileSync(gprPath, 'utf8');
        const project: DeployProjectInfo = { gprPath, gprText, gprInfo: parseGpr(gprText), folderName: 'App', projectName: 'App' };
        const target = {
            directActive: true,
            ftpProjectDir: '/GPL/App',
            libraryPlan: { uploads: [{ raw: 'PaL', localDir: ws.pal, remoteDir: '/GPL/PaL' }], covered: [], embedded: [], skipped: [], unresolved: [] },
        } as unknown as DeployTarget;
        const ctx = fakeContext(ws.app, { removeUnusedMembers: true, keepFiles: ['FTL.Offset'] }, ip);
        const prepared = preparePreprocess(ctx, project, target)!;
        const staged = fs.readFileSync(path.join(prepared.uploadDirFor(ws.pal), 'Core_Parse.gpl'), 'utf8');
        assert.strictEqual(staged, 'Module PRA\r\n    Public Sub ParseLine(s As String)\r\n    End Sub\r\n\r\n\r\n\r\nEnd Module\r\n');
        // Net_Client(NTC) 은 파일 제외가 꺼져 있으니 선언 단위로 비워진다. Frame_Tool 의 Offset 은 keep.
        const ntc = fs.readFileSync(path.join(prepared.uploadDirFor(ws.pal), 'Net_Client.gpl'), 'utf8');
        // 선언이 하나도 안 남은 Module 은 껍데기(Module·End Module)까지 비운다.
        assert.strictEqual(ntc, '\r\n\r\n\r\n\r\n');
        assert.ok(fs.readFileSync(path.join(prepared.uploadDirFor(ws.pal), 'Frame_Tool.gpl'), 'utf8').includes('Offset'));
        assert.strictEqual(fs.readFileSync(path.join(prepared.uploadDirFor(ws.app), 'App.gpl'), 'utf8'), fs.readFileSync(path.join(ws.app, 'App.gpl'), 'utf8'));
        const s = ctx.result.preprocess!;
        assert.strictEqual(s.removedMemberCount, 3);
        assert.deepStrictEqual(s.removedMembers!.filter(m => m.kind !== 'module').map(m => `${m.container}.${m.name}`).sort(), ['pra.Dead', 'ntc.Connect'].sort());
        assert.deepStrictEqual(s.removedMembers!.filter(m => m.kind === 'module').map(m => m.name), ['ntc']);
        assert.match(preprocessUndefinedSymbolHint('*Undefined symbol* Connect', prepared.hintEntries)!, /Net_Client\.gpl:2 \(ntc\.Connect\)/);
    } finally {
        fs.rmSync(ws.projects, { recursive: true, force: true });
        fs.rmSync(preprocessStageDir(ip, ''), { recursive: true, force: true });
    }
});

test('deployPreprocess: -729 안내 — 원본 어디에도 선언이 없는 이름이면(전처리와 무관) 안내를 내지 않는다', () => {
    const excluded = [{ remotePath: '/GPL/PaL/Net_Client.gpl', declared: ['ntc', 'connect'] }];
    const declared = new Set(['brk', 'ntc', 'connect']);
    const has = (n: string): boolean => declared.has(n);
    assert.strictEqual(preprocessUndefinedSymbolHint('Gantry_Service.gpl:114:(-729): *Undefined symbol* BRK.StagedSetupChanges', excluded, has), undefined);
    assert.match(preprocessUndefinedSymbolHint('*Undefined symbol* NTC.Connect', excluded, has)!, /Net_Client\.gpl/);
    assert.match(preprocessUndefinedSymbolHint('*Undefined symbol* NTC', excluded, has)!, /Net_Client\.gpl/);
});

test('deployPreprocess: ensureTrailingNewline — 끝 줄바꿈이 없으면 그 파일의 EOL 로 붙인다', () => {
    const t = (s: string): string => ensureTrailingNewline(Buffer.from(s, 'latin1')).toString('latin1');
    assert.strictEqual(t('A\r\nB'), 'A\r\nB\r\n');
    assert.strictEqual(t('A\nB'), 'A\nB\n');
    assert.strictEqual(t('A'), 'A\r\n');
    assert.strictEqual(t('A\r\nB\r\n'), 'A\r\nB\r\n');
    assert.strictEqual(t(''), '');
});

test('deployPreprocessStage: 사본의 .gpl 은 끝 줄바꿈으로 끝나고(-505 방지), 남긴 라이브러리 파일은 이유와 함께 kept 에 기록된다', () => {
    const ws = makeWorkspace();
    const ip = '10.250.0.4';
    try {
        fs.writeFileSync(path.join(ws.pal, 'Core_Parse.gpl'), 'Module PRA\n    Public Sub ParseLine(s As String)\n    End Sub\nEnd Module');
        const gprPath = path.join(ws.app, 'Project.gpr');
        const gprText = fs.readFileSync(gprPath, 'utf8');
        const project: DeployProjectInfo = { gprPath, gprText, gprInfo: parseGpr(gprText), folderName: 'App', projectName: 'App' };
        const target = {
            directActive: true,
            ftpProjectDir: '/GPL/App',
            libraryPlan: { uploads: [{ raw: 'PaL', localDir: ws.pal, remoteDir: '/GPL/PaL' }], covered: [], embedded: [], skipped: [], unresolved: [] },
        } as unknown as DeployTarget;
        const ctx = fakeContext(ws.app, { excludeUnreachableLibraryFiles: true }, ip);
        const prepared = preparePreprocess(ctx, project, target)!;
        assert.strictEqual(fs.readFileSync(path.join(prepared.uploadDirFor(ws.pal), 'Core_Parse.gpl'), 'utf8'),
            'Module PRA\n    Public Sub ParseLine(s As String)\n    End Sub\nEnd Module\n');
        const s = ctx.result.preprocess!;
        const byFile = Object.fromEntries((s.kept ?? []).map(k => [k.remotePath, k.reason]));
        assert.strictEqual(byFile['/GPL/PaL/Core_Parse.gpl'], 'name pra referenced from /GPL/App/App.gpl:4');
        assert.strictEqual(s.keptCount, s.kept!.length);
        assert.ok(prepared.declaredInOriginal('parseline') && !prepared.declaredInOriginal('staged_setup'));
    } finally {
        fs.rmSync(ws.projects, { recursive: true, force: true });
        fs.rmSync(preprocessStageDir(ip, ''), { recursive: true, force: true });
    }
});

test('deployPreprocessStage: 미사용 제외가 꺼져 있어도 닿지 않는 라이브러리 파일 수·KB·실행 메모리 추정을 정보로 남기고, 파일은 건드리지 않는다', () => {
    const ws = makeWorkspace();
    try {
        const gprPath = path.join(ws.app, 'Project.gpr');
        const gprText = fs.readFileSync(gprPath, 'utf8');
        const project: DeployProjectInfo = { gprPath, gprText, gprInfo: parseGpr(gprText), folderName: 'App', projectName: 'App' };
        const target = {
            directActive: true,
            ftpProjectDir: '/GPL/App',
            libraryPlan: { uploads: [{ raw: 'PaL', localDir: ws.pal, remoteDir: '/GPL/PaL' }], covered: [], embedded: [], skipped: [], unresolved: [] },
        } as unknown as DeployTarget;
        const ctx = fakeContext(ws.app, {}, '10.250.0.4');
        adviseUnreachableLibraryFiles(ctx, project, target);
        // 안 불리는 파일: Net_Client(NTC)·Frame_Tool(FTL). 불리는 파일: Core_Parse(PRA)·Flow_Recorder(FLR, 문자열 진입점).
        assert.strictEqual(ctx.result.precheckWarnings.length, 1);
        assert.match(ctx.result.precheckWarnings[0], /닿지 않는 라이브러리 파일 2개, 소스 [\d.]+ [KB]+ 를/);
        assert.match(ctx.result.precheckWarnings[0], /4\.2배/);
        assert.strictEqual(ctx.result.preprocess, undefined);
        // 클래식 경로·변경 파일 경로는 하지 않는다.
        const classic = fakeContext(ws.app, {}, '10.250.0.4');
        adviseUnreachableLibraryFiles(classic, project, { ...target, directActive: false } as DeployTarget);
        assert.deepStrictEqual(classic.result.precheckWarnings, []);
        assert.ok(fs.existsSync(path.join(ws.pal, 'Net_Client.gpl')));
    } finally {
        fs.rmSync(ws.projects, { recursive: true, force: true });
    }
});

test('deployPreprocess: describeUnreachableLibraryFiles — 없으면 undefined, 있으면 KB 와 4.2배 추정 MB', () => {
    assert.strictEqual(describeUnreachableLibraryFiles([]), undefined);
    const note = describeUnreachableLibraryFiles([{ bytes: 44596 }, { bytes: 9267 }])!;
    assert.match(note, /2개, 소스 52\.\d KB/);
    assert.match(note, /≈ 2\d\d\.\d KB 추정/);
});

test('deployPreprocessStage: removeUnusedMembers — 쓰는 모듈 안의 불리지 않는 Public Function·Sub(Data_Apon 의 GetDbl 꼴)이 제거 대상이고 불리는 것은 남는다', () => {
    const ws = makeWorkspace();
    const ip = '10.250.0.5';
    try {
        fs.writeFileSync(path.join(ws.pal, 'Core_Parse.gpl'), [
            'Module PRA',
            '    Public Sub ParseLine(s As String)',
            '    End Sub',
            '    Public Function GetDbl(key As String) As Double',
            '        Return 0',
            '    End Function',
            '    Public Sub SetDbl(key As String, v As Double)',
            '    End Sub',
            'End Module', ''].join('\r\n'));
        const gprPath = path.join(ws.app, 'Project.gpr');
        const gprText = fs.readFileSync(gprPath, 'utf8');
        const project: DeployProjectInfo = { gprPath, gprText, gprInfo: parseGpr(gprText), folderName: 'App', projectName: 'App' };
        const target = {
            directActive: true, ftpProjectDir: '/GPL/App',
            libraryPlan: { uploads: [{ raw: 'PaL', localDir: ws.pal, remoteDir: '/GPL/PaL' }], covered: [], embedded: [], skipped: [], unresolved: [] },
        } as unknown as DeployTarget;
        const ctx = fakeContext(ws.app, { removeUnusedMembers: true }, ip);
        const prepared = preparePreprocess(ctx, project, target)!;
        const staged = fs.readFileSync(path.join(prepared.uploadDirFor(ws.pal), 'Core_Parse.gpl'), 'utf8');
        assert.ok(staged.includes('ParseLine'));
        assert.ok(!staged.includes('GetDbl') && !staged.includes('SetDbl'));
        assert.strictEqual(staged.split('\r\n').length, 10, '줄 수 유지');
        const names = ctx.result.preprocess!.removedMembers!.filter(m => m.container === 'pra' || m.container === 'PRA').map(m => m.name).sort();
        assert.deepStrictEqual(names, ['GetDbl', 'SetDbl']);
    } finally {
        fs.rmSync(ws.projects, { recursive: true, force: true });
        fs.rmSync(preprocessStageDir(ip, ''), { recursive: true, force: true });
    }
});
