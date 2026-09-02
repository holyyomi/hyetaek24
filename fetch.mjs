// 보조금24(행정안전부_대한민국 공공서비스(혜택) 정보) 전량 수집 스크립트
// 실행: node fetch.mjs   (같은 폴더 .env 의 GOV24_KEY 사용)
// 산출: data.json — index.html 이 읽는 검색용 슬림 데이터
// 주의: 이 파일과 .env 는 내 PC에서만 쓴다. 배포물에 키가 들어가지 않는다.

import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const BASE = "https://api.odcloud.kr/api";
const PER_PAGE = 1000;
const WAIT_MS = 300;

// ---------- 키 로드 (.env 직접 파싱, 의존성 0) ----------
function loadKey() {
  let env;
  try {
    env = readFileSync(join(HERE, ".env"), "utf-8");
  } catch {
    fail(".env 파일이 없습니다. GOV24_KEY=... 를 넣은 .env 를 만들어 주세요.");
  }
  const m = env.match(/^GOV24_KEY=(.+)$/m);
  if (!m || !m[1].trim()) {
    fail(".env 에 GOV24_KEY 값이 비어 있습니다.");
  }
  let key = m[1].trim().replace(/^["']|["']$/g, "");
  // Encoding 키(%2B 등 포함)면 디코드해서 원형으로 통일 — URLSearchParams가 다시 인코딩한다
  if (/%[0-9A-Fa-f]{2}/.test(key)) key = decodeURIComponent(key);
  return key;
}

function fail(msg) {
  console.error("[실패] " + msg);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- API 호출 ----------
async function callApi(key, path, page) {
  const qs = new URLSearchParams({
    serviceKey: key,
    page: String(page),
    perPage: String(PER_PAGE),
    returnType: "JSON",
  });
  const url = `${BASE}${path}?${qs}`;
  const res = await fetch(url);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    fail(`${path} p${page}: JSON 아님 (HTTP ${res.status})\n${text.slice(0, 300)}`);
  }
  // odcloud 인증 실패는 200이 아니라 401/500 + 한국어 메시지로 온다
  if (!res.ok || json.code !== undefined && json.data === undefined) {
    const msg = json.msg || json.message || text.slice(0, 200);
    if (/등록되지 않은/.test(msg)) {
      fail(
        `인증키가 이 데이터에 등록되어 있지 않습니다 (영상 4:48 함정).\n` +
          `→ data.go.kr 마이페이지 > 활용신청 현황에 "공공서비스(혜택) 정보"가 승인 상태인지 확인하세요.\n` +
          `→ 신청 직후라면 안내대로 1~2시간 뒤 다시 실행.\n원문: ${msg}`
      );
    }
    fail(`${path} p${page}: HTTP ${res.status} — ${msg}`);
  }
  return json;
}

async function fetchAll(key, path, label) {
  const first = await callApi(key, path, 1);
  const total = first.totalCount;
  if (!Number.isInteger(total) || total <= 0) {
    fail(`${label}: totalCount=${total} — 0건은 성공이 아닙니다. 응답 구조를 확인하세요.`);
  }
  const rows = [...first.data];
  const pages = Math.ceil(total / PER_PAGE);
  console.log(`[${label}] 총 ${total}건, ${pages}페이지`);
  for (let p = 2; p <= pages; p++) {
    await sleep(WAIT_MS);
    const j = await callApi(key, path, p);
    rows.push(...j.data);
    process.stdout.write(`\r[${label}] ${rows.length}/${total}`);
  }
  console.log(`\r[${label}] ${rows.length}/${total} 완료`);
  if (rows.length !== total) {
    fail(`${label}: 수집 ${rows.length}건 != totalCount ${total}건 — 불일치. 재실행하세요.`);
  }
  return rows;
}

// ---------- 슬림화 ----------
// 행 배열 포맷: 키 반복 제거. 상세조회URL은 서비스ID로 100% 유도되므로 제외
// (검증: 10,967건 전부 https://www.gov.kr/portal/rcvfvrSvc/dtlEx/{서비스ID})
const FIELDS = [
  "서비스ID",
  "서비스명",
  "서비스목적요약",
  "지원내용",
  "신청기한",
  "신청방법",
  "소관기관명",
  "소관기관유형",
  "사용자구분",
  "서비스분야",
  // 아래 3개는 지원조건에서 파생
  "연령시작", // JA0110 (없으면 null)
  "연령종료", // JA0111 (없으면 null)
  "조건코드", // "0101,0204,0326" — JA 접두사 뗀 Y 코드들. 조건표 없으면 null
];

function main() {
  return (async () => {
    const key = loadKey();
    console.log("수집 시작 —", new Date().toISOString());

    const list = await fetchAll(key, "/gov24/v3/serviceList", "목록");
    const conds = await fetchAll(key, "/gov24/v3/supportConditions", "지원조건");

    // 지원조건을 서비스ID로 인덱싱
    const condById = new Map();
    for (const c of conds) condById.set(c["서비스ID"], c);

    let noCond = 0;
    const rows = list.map((s) => {
      const row = [
        s["서비스ID"] ?? "",
        s["서비스명"] ?? "",
        s["서비스목적요약"] ?? "",
        s["지원내용"] ?? "",
        s["신청기한"] ?? "",
        s["신청방법"] ?? "",
        s["소관기관명"] ?? "",
        s["소관기관유형"] ?? "",
        s["사용자구분"] ?? "",
        s["서비스분야"] ?? "",
      ];
      const c = condById.get(s["서비스ID"]);
      if (c) {
        const codes = [];
        let ageMin = null;
        let ageMax = null;
        for (const [k, v] of Object.entries(c)) {
          const m = /^JA(\d+)$/.exec(k);
          if (!m || v === null || v === "" || v === undefined) continue;
          if (k === "JA0110") ageMin = Number(v);
          else if (k === "JA0111") ageMax = Number(v);
          else if (v === "Y") codes.push(m[1]);
        }
        codes.sort();
        row.push(ageMin, ageMax, codes.join(","));
      } else {
        noCond++;
        row.push(null, null, null); // 조건표 자체가 없는 사업 — 조건 무관으로 취급
      }
      return row;
    });

    const out = {
      기준일: new Date().toISOString().slice(0, 10),
      출처: "공공데이터포털 행정안전부_대한민국 공공서비스(혜택) 정보 (data.go.kr/data/15113968)",
      상세URL패턴: "https://www.gov.kr/portal/rcvfvrSvc/dtlEx/{서비스ID}",
      총건수: rows.length,
      조건표없음: noCond,
      fields: FIELDS,
      rows,
    };

    const jsonText = JSON.stringify(out);

    // ---------- 유출 방지: 산출물에 키 문자열이 있으면 저장 중단 ----------
    if (jsonText.includes(key) || jsonText.includes(encodeURIComponent(key))) {
      fail("data.json 내용에 인증키가 포함되어 있어 저장을 중단했습니다.");
    }

    // 제자리 쓰기 금지 — 임시파일 후 교체 (feedback-inplace-write-truncates-on-encode-error)
    const tmp = join(HERE, "data.json.tmp");
    writeFileSync(tmp, jsonText, "utf-8");
    renameSync(tmp, join(HERE, "data.json"));

    const mb = (Buffer.byteLength(jsonText) / 1024 / 1024).toFixed(1);
    console.log(`저장 완료: data.json (${mb}MB, ${rows.length}건, 조건표없음 ${noCond}건)`);
  })();
}

main().catch((e) => fail(e.stack || String(e)));
