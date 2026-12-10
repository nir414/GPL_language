import test from 'node:test';
import assert from 'node:assert/strict';
import { isFtpTimeoutMessage, isUploadTimeoutFailure, uploadTimeoutRecovery } from '../src/deployRecovery.js';

test('업로드 단계의 FTP 타임아웃만 재시도 금지 복구로 바뀐다', () => {
  const msg = '/GPL 목록 조회 실패: Timeout (control socket) — /flash/projects로 폴백하지 않고 업로드를 중단합니다.';
  assert.equal(isUploadTimeoutFailure('UPLOAD', msg), true);
  assert.equal(isUploadTimeoutFailure('UPLOAD', '550 DELE failed.'), false);
  assert.equal(isUploadTimeoutFailure('COMPILE', msg), false);
  assert.equal(isFtpTimeoutMessage('connect ETIMEDOUT 192.168.0.1:21'), true);
  assert.equal(isFtpTimeoutMessage(undefined), false);
});

test('복구 지시: 재시도 금지 + controller_status 로 먼저 관측', () => {
  const r = uploadTimeoutRecovery();
  assert.equal(r.action, 'CHECK_OPERATION');
  assert.equal(r.retryCurrentCommand, false);
  assert.equal(r.safeToRepeat, false);
  assert.equal(r.retryable, false);
  assert.match(r.detail, /곧바로 다시 보내지 말 것/);
  assert.match(r.detail, /controller_status/);
});

test('업로드 단계의 연결 끊김(ECONNRESET 등, 타임아웃 제외)은 연결 상태 먼저 확인 + partialUpload 안내', async () => {
  const { isUploadConnectionLostFailure, uploadConnectionLostRecovery } = await import('../src/deployRecovery.js');
  const msg = '라이브러리 PaL 업로드 실패(/GPL/PaL): read ECONNRESET (data socket)';
  assert.equal(isUploadConnectionLostFailure('UPLOAD', msg), true);
  assert.equal(isUploadConnectionLostFailure('UPLOAD', 'connect ETIMEDOUT 192.168.0.1:21'), false, '타임아웃은 기존 경로');
  assert.equal(isUploadConnectionLostFailure('UPLOAD', '550 DELE failed.'), false);
  assert.equal(isUploadConnectionLostFailure('COMPILE', msg), false);
  const r = uploadConnectionLostRecovery();
  assert.equal(r.action, 'CHECK_OPERATION');
  assert.equal(r.retryCurrentCommand, false);
  assert.equal(r.retryable, false);
  assert.match(r.detail, /controller_status/);
  assert.match(r.detail, /partialUpload/);
});
