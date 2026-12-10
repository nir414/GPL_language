/**
 * `gpl.saveToFlash` 가 `/flash/projects` 에 미러할 폴더 계획(순수) — 고른 프로젝트 폴더 하나와, 배포(`/GPL` 직접 업로드)와
 * 같은 `resolveLibraryUploadPlan`(`.gpr` 의 `ProjectLibrary` 전이)이 낸 라이브러리 폴더들이다.
 *
 * 왜(2026-12-04 SamplePrep·Bio 수신함 §1): Save to Flash 가 프로젝트 폴더만 미러하면 "Deploy 로 시험 → Save to Flash 로 영구 저장" 뒤
 * `/flash/projects/<App>` 만 새 판이고 라이브러리 폴더(`Gantry`·`PaL`)는 옛 판으로 남는다. 자동 실행이 flash 판을 읽으므로
 * 재부팅 뒤 옛 라이브러리와 섞인다.
 *
 * 하드 규칙 10: 이 계획은 폴더 단위 미러(원격 전용 파일 삭제는 각 폴더 안에서만, 프로젝트 폴더와 같은 동작)만 만들고
 * `/flash/projects` 자체를 비우거나 폴더를 통째로 지우는 단계는 만들지 않는다.
 *
 * vscode·fs 를 쓰지 않는다(Node 단독 테스트: test/controller/deployment/flashSavePlan.test.ts).
 */

import type { LibraryUploadPlan } from './libraryUploadPlan';

export interface FlashMirrorStep {
    kind: 'project' | 'library';
    /** 사람에게 보이는 이름 — 프로젝트 이름 또는 `.gpr` 의 `ProjectLibrary` 값. */
    label: string;
    localDir: string;
    /** `<flashRoot>/<이름 또는 ProjectLibrary 값>`. */
    remoteDir: string;
}

export interface FlashSavePlan {
    /** 미러할 순서 — 라이브러리를 먼저, 프로젝트를 마지막에 둔다(중간에 실패해도 flash 의 프로젝트가 새 라이브러리 없이 새 판이 되지 않도록). */
    steps: FlashMirrorStep[];
    /** 함께 저장되는 라이브러리 이름(`ProjectLibrary` 값). */
    libraries: string[];
    /** 함께 저장하지 못하는 라이브러리(사유 포함) — 확인 창과 Output 에 알린다. */
    notSaved: string[];
}

export function planFlashSave(input: {
    projectDir: string;
    projectName: string;
    /** 설정 `ftpFlashProjectsPath`(끝 슬래시 없이 쓴다). */
    flashRoot: string;
    /** 배포와 같은 계획 — `resolveLibraryUploadPlan` 의 `remoteRoot` 를 `flashRoot` 로 풀어 만든다. 없으면(설정 끔·계산 실패) 프로젝트 폴더만. */
    libraryPlan?: LibraryUploadPlan;
}): FlashSavePlan {
    const flashRoot = input.flashRoot.replace(/\/+$/, '');
    const libs = input.libraryPlan?.uploads ?? [];
    const steps: FlashMirrorStep[] = libs.map(l => ({
        kind: 'library' as const, label: l.raw, localDir: l.localDir,
        remoteDir: l.remoteDir,
    }));
    steps.push({ kind: 'project', label: input.projectName, localDir: input.projectDir, remoteDir: `${flashRoot}/${input.projectName}` });
    const notSaved = [
        ...(input.libraryPlan?.skipped ?? []).map(s => `${s.raw} (${s.reason})`),
        ...(input.libraryPlan?.unresolved ?? []).map(u => `${u} (로컬에서 폴더를 찾지 못함)`),
    ];
    return { steps, libraries: libs.map(l => l.raw), notSaved };
}

/** 저장 전 확인 창 본문 — 함께 저장될 라이브러리와 저장되지 않는 라이브러리를 밝힌다. 라이브러리가 없으면 undefined(확인 창 불필요). */
export function describeFlashSaveConfirm(plan: FlashSavePlan, flashRoot: string): string | undefined {
    if (plan.libraries.length === 0 && plan.notSaved.length === 0) { return undefined; }
    const root = flashRoot.replace(/\/+$/, '');
    const lines = [`${root} 에 프로젝트와 함께 저장될 라이브러리: ${plan.libraries.length > 0 ? plan.libraries.join(', ') : '없음'}`];
    if (plan.notSaved.length > 0) { lines.push(`저장하지 않는 라이브러리: ${plan.notSaved.join(', ')}`); }
    lines.push('각 폴더에서 로컬에 없는 원격 파일은 삭제됩니다(미러).');
    return lines.join('\n');
}
