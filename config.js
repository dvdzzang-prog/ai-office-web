/**
 * AI 비서실 대시보드 설정.
 * 여기에는 비밀값을 절대 넣지 않습니다. GOOGLE_CLIENT_ID는 공개 값(브라우저에 노출되는 OAuth 클라이언트 ID)입니다.
 *
 * 1) GOOGLE_CLIENT_ID: Google Cloud Console → 사용자 인증 정보 → OAuth 2.0 클라이언트 ID(웹 애플리케이션)
 *    승인된 JavaScript 원본에 이 대시보드 주소(예: https://<아이디>.github.io)를 등록하세요.
 * 2) RELAY_BASE_URL: Render에 배포한 릴레이 서버 주소(끝에 / 없이).
 */
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "YOUR_GOOGLE_CLIENT_ID.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://YOUR-SERVICE.onrender.com",
};
