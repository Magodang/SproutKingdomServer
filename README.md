# 아레나 서버 배포 가이드

파일 3개면 됩니다. 외부 패키지는 없습니다.

- `arena-server.js`: 서버 코드
- `game-data.json`: 영웅 목록과 수치 상한
- `package.json`: 실행 명령

## 1. 내 PC에서 먼저 확인하기

1. Node.js 18 이상을 설치합니다.
2. 이 폴더에서 아래 명령을 실행합니다.

   ```
   npm run test-local
   ```

   - 로그인 토큰 확인을 끈 테스트 모드로 실행됩니다.
   - 이 모드에서는 요청 헤더 `X-Test-Player: 아무이름`이 그대로 플레이어 ID가 됩니다.
3. 브라우저에서 `http://localhost:8787/health`를 열어 `{"ok":true,...}`가 나오는지 확인합니다.

> 게임(에디터)에서 내 PC 서버에 연결할 때는 토큰 확인을 켜야 합니다. `npm start`로 실행하세요.
> 테스트 모드는 토큰을 보지 않기 때문에, 그 상태로는 모든 기기가 같은 `tester` 플레이어가 됩니다.

## 2. Railway에 올리기 (추천)

1. GitHub에 이 `Server` 폴더만 담은 저장소를 만듭니다.
2. https://railway.app 에서 New Project → Deploy from GitHub repo → 그 저장소를 선택합니다.
   - `package.json`의 `npm start`가 자동으로 실행됩니다.
3. **Volume을 꼭 추가합니다.** (서비스 설정 안에는 Volume 탭이 없습니다)
   - 프로젝트 화면(서비스 카드들이 보이는 캔버스)에서 **서비스 카드를 오른쪽 클릭 → Attach Volume**을 누릅니다.
     - 또는 캔버스 빈 곳을 오른쪽 클릭하거나 `Ctrl+K`를 눌러 `Volume`을 검색해 만든 뒤 서비스에 연결합니다.
   - Mount path에 `/data`를 입력하고 저장합니다.
   - 서버는 Railway가 자동으로 넣어 주는 볼륨 경로(`RAILWAY_VOLUME_MOUNT_PATH`)를 알아서 씁니다. `DATA_DIR`는 따로 안 넣어도 됩니다.
   - 화면에서 메뉴가 안 보이면 CLI로도 됩니다: `railway link`로 프로젝트를 고른 뒤 `railway volume add --mount-path /data`
   - Volume이 없으면 서버가 재시작될 때마다 모든 방어 팀과 점수가 사라집니다.
4. Variables에 아래 값도 넣습니다.
   - `UGS_PROJECT_ID`: Unity Dashboard → Project Settings의 Project ID입니다. 넣으면 다른 게임의 로그인 토큰을 거부합니다.
   - `DAILY_ATTACKS` (선택): 하루 공격 횟수 제한입니다. 기본값은 100입니다.
5. Settings → Networking → Generate Domain을 누르면 `https://xxxx.up.railway.app` 같은 주소가 생깁니다.
6. `주소/health`를 열어 동작을 확인합니다.

Fly.io나 Render 유료 플랜도 같은 방식입니다. 영구 디스크를 붙이고 `DATA_DIR`을 지정하면 됩니다.

## 3. 게임에 연결하기

`Assets/SproutKingdom/Scripts/Systems/Arena.cs`에서 아래 줄을 바꾼 뒤 빌드합니다.

```csharp
public const string OfficialServer = "https://xxxx.up.railway.app";
```

- **반드시 https 주소를 넣어야 합니다.** 모바일은 http 통신을 막습니다.
- 공식 아레나에는 **계정에 로그인한 유저만** 들어옵니다.
  - 로그인하지 않았거나 서버에 연결되지 않으면 봇과 싸우는 연습 모드로 동작합니다.

## 4. 보안 장치

| 문제 | 막는 방법 |
|---|---|
| 남의 이름으로 요청 | 모든 요청에 Unity 로그인 토큰을 붙이고, 서버가 Unity 공개키로 서명을 확인합니다. 플레이어 ID는 토큰에서 꺼냅니다. |
| 싸우지 않고 승리 보고 | 서버가 발급한 매치 ID로만 결과를 보고할 수 있고, 한 번만 쓸 수 있습니다. 매치 ID는 10분 동안 유효하고, `/start` 후 6초가 지나야 결과를 받습니다. |
| 봇 점수 조작 | 봇 점수도 서버가 정하고 기억합니다. |
| 무한 공격 | 하루 공격 횟수를 제한합니다 (`DAILY_ATTACKS`). |
| 방어 팀 수치 조작 | 존재하는 영웅만, 중복 없이 5명 이하만 받습니다. 레벨·별·스킬·각성과 룬 수치 상한도 검사합니다 (`game-data.json`의 `limits`). |
| 데이터 손상 | 임시 파일에 쓴 뒤 교체하는 방식으로 저장합니다. 하루 한 번 `backups/`에 백업하고 7일치를 보관합니다. |

남은 한계: 전투는 각자의 기기에서 돌아갑니다. 그래서 "진 전투를 이겼다고 보고"하는 조작은 완전히 막을 수 없습니다. 위 장치들이 그 피해를 하루 공격 횟수 안으로 묶어 둡니다.

## 5. 새 영웅을 추가했을 때

`game-data.json`의 `heroes` 목록에 그 영웅의 id를 추가해야 합니다. 목록에 없는 영웅이 방어 팀에 있으면 방어 팀 업로드가 거절됩니다.

- `GameDatabase.cs`의 영웅 목록에서 다시 뽑아도 됩니다.
- 룬·연구소가 강해져서 정상 유저가 상한에 걸리면 `limits` 값을 올리세요.
- 수정한 뒤에는 서버를 다시 배포해야 반영됩니다.

## 6. 시즌

- 매주 월요일 0시(한국 시간)에 시즌이 바뀝니다.
- 지난주에 한 번 이상 공격한 유저에게 최종 순위와 점수가 기록됩니다.
- 모든 유저의 점수는 `1000 + (점수 - 1000) / 2`로 초기화됩니다.
- 보상은 지난 시즌 점수의 티어 기준입니다. 금액은 `arena-server.js`의 `REWARDS` 표에서 바꿀 수 있습니다.
- 다음에 아레나에 들어가면 받기 창이 뜨고, 한 번만 받을 수 있습니다.

## 7. 친구

- 플레이어마다 8자리 친구 코드가 자동으로 생깁니다. 게임의 아레나 → 친구 화면에 표시됩니다.
- 코드를 입력하면 바로 **서로** 친구가 됩니다. 최대 50명이고, 삭제하면 양쪽에서 같이 지워집니다.
- 친선전은 게임 안에서만 돌아갑니다. 서버에는 결과를 보내지 않고, 점수·보상·횟수 제한도 없습니다.

## 8. 공지 우편 보내기 (쿠폰 대신)

1. Railway Variables에 `ADMIN_KEY`를 넣습니다. 남이 추측할 수 없는 긴 문자열로 정하세요.
2. 내 PC의 터미널에서 아래 명령으로 보냅니다. Windows는 PowerShell 대신 "명령 프롬프트(cmd)"나 Git Bash에서 실행하세요.

   ```
   curl -X POST https://xxxx.up.railway.app/admin/mail -H "X-Admin-Key: 내키" -H "Content-Type: application/json" -d "{\"title\":\"점검 보상\",\"body\":\"기다려 주셔서 감사합니다\",\"gems\":1000,\"stdTickets\":10,\"days\":7}"
   ```

   - 넣을 수 있는 보상: `gems`, `gold`, `berries`, `stdTickets`, `pickTickets`, `destinyTickets`
   - `days`: 우편이 유지되는 기간(일)입니다. 기본 14일입니다.
3. 우편은 계정에 로그인한 모든 유저의 왕국 화면 우편함에 나타납니다. 한 사람이 한 번만 받을 수 있습니다.
4. 관리 명령
   - 보낸 목록 보기: `curl https://xxxx.up.railway.app/admin/mail -H "X-Admin-Key: 내키"`
   - 우편 지우기: `curl -X DELETE "https://xxxx.up.railway.app/admin/mail?id=우편ID" -H "X-Admin-Key: 내키"`
