// 배포 실패 복구 지시 중 업로드 FTP 타임아웃 — 확장 controller/automation/automationRecovery.ts(deployFailureRecovery)와 같은 결론.
// 2026-11-05 inbox: 같은 부팅 4번째 재배포 사이클에서 FTP 제어 소켓 타임아웃 뒤 1402 가 끊겼는데, 응답이 "같은 요청 재시도 가능"이라
// 19 초 뒤 재시도가 나가 채널 교란을 키웠다. 업로드 단계 타임아웃은 재시도 전에 controller_status 로 먼저 관측하게 한다.

/** FTP 타임아웃(`Timeout (control socket)`·`ETIMEDOUT` 등)으로 보이는 메시지인가. */
export function isFtpTimeoutMessage(message) {
  return /\btimeout\b|timed out|ETIMEDOUT/i.test(String(message ?? ''));
}

/** FTP 데이터·제어 소켓이 끊긴 메시지(`read ECONNRESET (data socket)` 등)인가 — 확장 automationRecovery.isFtpConnectionLostMessage 와 같은 규칙. */
export function isFtpConnectionLostMessage(message) {
  return /ECONNRESET|ECONNREFUSED|EPIPE|ENETUNREACH|EHOSTUNREACH|socket hang up/i.test(String(message ?? ''));
}

/** 업로드 단계의 FTP 타임아웃이면 true — 이때만 일반 UPLOAD 복구(같은 요청 재시도)를 대체한다. */
export function isUploadTimeoutFailure(failedPhase, failedStatusMessage) {
  return failedPhase === 'UPLOAD' && isFtpTimeoutMessage(failedStatusMessage);
}

/** 업로드 단계에서 연결이 끊긴 실패(타임아웃이 아닌 것) — 같은 요청을 곧바로 다시 보내지 않고 연결 상태부터 확인한다. */
export function isUploadConnectionLostFailure(failedPhase, failedStatusMessage) {
  return failedPhase === 'UPLOAD' && !isFtpTimeoutMessage(failedStatusMessage) && isFtpConnectionLostMessage(failedStatusMessage);
}

export function uploadConnectionLostRecovery() {
  return {
    action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: false, retryable: false,
    detail: '업로드 중 제어기와의 연결이 끊겼다(ECONNRESET 등). **같은 배포를 곧바로 다시 보내지 말 것** — 확장 연결이 함께 끊겨 재시도가 CONTROLLER_UNVERIFIED 로 끝난 사례가 있다. '
      + 'controller_status 로 확장 연결·명령 콘솔·FTP 상태를 먼저 확인하고 안정된 뒤 다시 보낼 것. /GPL 에 프로젝트·라이브러리가 반쯤 남았을 수 있다(result.partialUpload) — '
      + '그 상태에서 Compile 하면 -508 일 수 있으니 끝까지 다시 올린 뒤에 할 것. 재부팅·전원 재투입은 사용자 확인 없이 권하지 말 것.',
  };
}

export function uploadTimeoutRecovery() {
  return {
    action: 'CHECK_OPERATION', retryCurrentCommand: false, safeToRepeat: false, retryable: false,
    detail: 'FTP 타임아웃으로 업로드가 중단됐다. **같은 배포를 곧바로 다시 보내지 말 것** — 타임아웃은 명령 콘솔 연결 유실로 이어진 적이 있다(같은 부팅 4번째 재배포 사이클). '
      + 'controller_status 로 명령 콘솔·FTP 상태를 먼저 관측하고, 응답이 안정된 뒤 다시 시도할 것. 재부팅·전원 재투입은 사용자 확인 없이 권하지 말 것.',
  };
}
