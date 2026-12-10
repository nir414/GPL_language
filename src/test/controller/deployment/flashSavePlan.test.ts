import * as assert from 'assert';
import * as path from 'path';
import { test } from '../../harness';
import { planLibraryUploads } from '../../../controller/deployment/libraryUploadPlan';
import { describeFlashSaveConfirm, planFlashSave } from '../../../controller/deployment/flashSavePlan';

const P = path.resolve('/ws/projects');
const at = (...seg: string[]): string => path.join(P, ...seg);
const FLASH = '/flash/projects';

test('flashSavePlan: App → Gantry → PaL — 라이브러리가 /flash/projects/<값> 로 프로젝트보다 먼저 미러된다(배포와 같은 계획)', () => {
    const libraryPlan = planLibraryUploads({
        projectDir: at('App'),
        refs: [{ raw: 'Gantry', dir: at('Gantry') }, { raw: 'PaL', dir: at('PaL') }],
        remoteRoot: FLASH,
    });
    const plan = planFlashSave({ projectDir: at('App'), projectName: 'App', flashRoot: `${FLASH}/`, libraryPlan });
    assert.deepStrictEqual(plan.steps.map(s => [s.kind, s.label, s.remoteDir]), [
        ['library', 'Gantry', '/flash/projects/Gantry'],
        ['library', 'PaL', '/flash/projects/PaL'],
        ['project', 'App', '/flash/projects/App'],
    ]);
    assert.deepStrictEqual(plan.libraries, ['Gantry', 'PaL']);
    const text = describeFlashSaveConfirm(plan, FLASH)!;
    assert.match(text, /Gantry, PaL/);
    assert.match(text, /삭제/);
});

test('flashSavePlan: 라이브러리 없음(또는 설정 끔)이면 프로젝트 폴더 한 단계뿐이고 확인 창 문구는 없다', () => {
    const plan = planFlashSave({ projectDir: at('App'), projectName: 'App', flashRoot: FLASH });
    assert.deepStrictEqual(plan.steps.map(s => s.remoteDir), ['/flash/projects/App']);
    assert.strictEqual(describeFlashSaveConfirm(plan, FLASH), undefined);
});

test('flashSavePlan: 저장하지 못하는 라이브러리(projects 밖·값 불일치·폴더 없음)는 사유와 함께 알린다', () => {
    const libraryPlan = planLibraryUploads({
        projectDir: at('App'),
        refs: [{ raw: 'Gone' }, { raw: '..\\Outside', dir: path.resolve('/elsewhere/Outside') }],
        remoteRoot: FLASH,
    });
    const plan = planFlashSave({ projectDir: at('App'), projectName: 'App', flashRoot: FLASH, libraryPlan });
    assert.strictEqual(plan.steps.length, 1);
    assert.strictEqual(plan.notSaved.length, 2);
    assert.match(describeFlashSaveConfirm(plan, FLASH)!, /저장하지 않는 라이브러리/);
});

test('flashSavePlan: 하드 규칙 10 — 모든 단계가 /flash/projects 의 하위 폴더이고 flash 루트 자체는 대상이 아니다', () => {
    const libraryPlan = planLibraryUploads({ projectDir: at('App'), refs: [{ raw: 'Lib\\PaL', dir: at('Lib', 'PaL') }], remoteRoot: FLASH });
    const plan = planFlashSave({ projectDir: at('App'), projectName: 'App', flashRoot: FLASH, libraryPlan });
    for (const s of plan.steps) {
        assert.ok(s.remoteDir.startsWith(`${FLASH}/`) && s.remoteDir.length > FLASH.length + 1, s.remoteDir);
    }
    assert.ok(plan.steps.some(s => s.remoteDir === '/flash/projects/Lib/PaL'));
});
