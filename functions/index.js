/**
 * Firebase Cloud Functions 진입점
 * 하나의 함수(api)가 /api/** 와 /auth/** 주소를 모두 처리합니다. (firebase.json의 rewrites 참고)
 */
'use strict';

const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { defineSecret, defineString } = require('firebase-functions/params');
const admin = require('firebase-admin');
// google-auth-library, web-push는 처음 쓸 때 불러옵니다 (서버가 켜지는 시간을 줄이려고).

const config = require('./config');
const { Store, FirestoreAdapter } = require('./src/store');
const { makeCalendarClient, calendarLinks } = require('./src/calendar');
const { makeMonitoringClient } = require('./src/monitoring');
const { handle } = require('./src/http');
const S = require('./src/service');
const { publicKeyFrom } = require('./src/push');

// 비밀 값 (firebase functions:secrets:set 으로 등록)
const SESSION_SECRET = defineSecret('SESSION_SECRET');
const KAKAO_CLIENT_SECRET = defineSecret('KAKAO_CLIENT_SECRET');
const ADMIN_SETUP_CODE = defineSecret('ADMIN_SETUP_CODE');
const VAPID_PRIVATE_KEY = defineSecret('VAPID_PRIVATE_KEY'); // 관리자 푸시 알림
// 일반 설정 값 (functions/.env 파일)
const KAKAO_REST_API_KEY = defineString('KAKAO_REST_API_KEY', { default: '' });
const PUBLIC_URL = defineString('PUBLIC_URL', { default: '' });
const CALENDAR_ID = defineString('CALENDAR_ID', { default: '' });
const CALENDAR_ICAL_URL = defineString('CALENDAR_ICAL_URL', { default: '' });

admin.initializeApp();
const store = new Store(new FirestoreAdapter(admin.firestore()));

let googleAuth = null;
async function calendarToken() {
  if (!googleAuth) { const { GoogleAuth } = require('google-auth-library'); googleAuth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/calendar.events'] }); }
  const client = await googleAuth.getClient();
  const t = await client.getAccessToken();
  return t.token || t;
}

// 서버 사용량 읽기 (앱 서버 계정에 '모니터링 뷰어' 역할 필요)
const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || (JSON.parse(process.env.FIREBASE_CONFIG || '{}').projectId) || '';
let monAuth = null;
const monitoring = makeMonitoringClient({
  projectId: PROJECT_ID, fetch,
  getToken: async () => {
    if (!monAuth) { const { GoogleAuth } = require('google-auth-library'); monAuth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/monitoring.read'] }); }
    const t = await (await monAuth.getClient()).getAccessToken();
    return t.token || t;
  },
});

// 푸시 알림 발송기 (VAPID 개인 키가 없으면 알림 기능을 끕니다)
let pushClient;
function getPush() {
  if (pushClient !== undefined) return pushClient;
  const priv = (VAPID_PRIVATE_KEY.value() || '').trim();
  if (!priv) return (pushClient = null);
  try {
    const publicKey = publicKeyFrom(priv);
    const url = PUBLIC_URL.value().trim();
    let webpush = null;
    const lib = () => {
      if (!webpush) { webpush = require('web-push'); webpush.setVapidDetails(/^https:\/\//.test(url) ? url : 'mailto:noreply@example.com', publicKey, priv); }
      return webpush;
    };
    pushClient = { publicKey, recent: new Map(), send: (sub, payload) => lib().sendNotification(sub, payload, { TTL: 86400 }) };
  } catch (e) {
    console.error('푸시 알림 설정 오류 (VAPID_PRIVATE_KEY 확인)', e.message);
    pushClient = null;
  }
  return pushClient;
}

exports.api = onRequest(
  // CPU 1개: 256MiB(CPU 1/6개)일 때보다 켜지는 시간과 응답이 빠르고, 한 서버가 여러 요청을 동시에 처리해요.
  { region: config.REGION, secrets: [SESSION_SECRET, KAKAO_CLIENT_SECRET, ADMIN_SETUP_CODE, VAPID_PRIVATE_KEY], maxInstances: 5, memory: '512MiB', cpu: 1, concurrency: 40 },
  async (req, res) => {
    const calendarId = CALENDAR_ID.value().trim();
    const env = {
      sessionSecret: SESSION_SECRET.value(),
      sessionDays: config.SESSION_DAYS,
      publicUrl: PUBLIC_URL.value().trim(),
      fetch,
      kakao: { restKey: KAKAO_REST_API_KEY.value().trim(), clientSecret: (KAKAO_CLIENT_SECRET.value() || '').trim() },
      deps: {
        store,
        config,
        kakaoReady: !!KAKAO_REST_API_KEY.value().trim(),
        setupCode: (ADMIN_SETUP_CODE.value() || '').trim(),
        calendar: calendarId ? makeCalendarClient({ calendarId, getToken: calendarToken, fetch }) : null,
        calendarLinks: calendarLinks(calendarId, CALENDAR_ICAL_URL.value().trim()),
        push: getPush(),
        monitoring,
      },
    };
    await handle(env, req, res);
  },
);

// 봉사 전날 알림: 매일 config.DUTY_REMIND 시각(서울)에 실행
exports.remindDuty = onSchedule(
  { schedule: `0 ${config.DUTY_REMIND.hour} * * *`, timeZone: 'Asia/Seoul', region: config.REGION, secrets: [VAPID_PRIVATE_KEY], memory: '256MiB' },
  async () => {
    const r = await S.remindDuty({ store, config, push: getPush() });
    console.log('봉사 전날 알림', r.date, '배정 ' + r.assigned + '명', '알림 대상 ' + r.people + '명', r.sent + '대 발송');
  },
);

// 다음 달 일정 입력 알림: 매일 config.INPUT_REMIND 시각(서울)에 실행하고, 마지막 주 월요일·목요일에만 보냅니다.
// (함수 이름은 예전 그대로 둡니다. 이름을 바꾸면 배포 때 옛 함수 삭제 확인이 필요해요.)
exports.remindMissing = onSchedule(
  { schedule: `0 ${config.INPUT_REMIND.hour} * * *`, timeZone: 'Asia/Seoul', region: config.REGION, secrets: [VAPID_PRIVATE_KEY], memory: '256MiB' },
  async () => {
    const r = await S.remindInput({ store, config, push: getPush() });
    if (r.kind) console.log('일정 입력 알림', r.kind, r.month, '미입력 ' + r.missing.length + '명', r.sent + '대 발송');
  },
);

// 서버 깨워 두기: 사람들이 쓰는 시간(서울 6시~23시)에 10분마다 가볍게 불러서,
// 오래 쉬다가 처음 열 때 몇 초씩 기다리는 일(콜드 스타트)을 줄입니다.
exports.keepWarm = onSchedule(
  { schedule: '*/10 6-23 * * *', timeZone: 'Asia/Seoul', region: config.REGION, memory: '256MiB', retryCount: 0 },
  async () => {
    const url = PUBLIC_URL.value().trim().replace(/\/+$/, '');
    if (!url) return;
    try { await fetch(url + '/api/ping', { headers: { 'Cache-Control': 'no-cache' } }); } catch (e) { /* 다음 번에 다시 */ }
  },
);
