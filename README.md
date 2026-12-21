# Filedrop

VPN 기기에서 기한과 한도가 있는 업로드 코드를 발급하고 다른 기기의 브라우저에서 파일을 보낸다. 공개 다운로드를 켜면 VPN이 없는 기기에도 파일 한 개를 링크로 보낼 수 있다. 관리 화면은 WireGuard를 통해서만 접근한다. 개인용 임시 저장소이며 장기 보관과 백업은 제공하지 않는다.

## 프로젝트 문서

| 궁금한 점 | 읽을 문서 |
| --- | --- |
| 지금은 누가 어떤 파일에 접근할 수 있나? | [설계서](docs/PLAN.md) · 권한, 파일 처리 흐름과 한도 |
| 처음 기획에서 무엇이 왜 바뀌었나? | [기획 변경 기록](docs/DECISIONS.md) · 검토한 대안, 선택의 근거와 관련 커밋 |
| 설치하거나 전송하다 막히면 어디부터 확인하나? | [개발 문답](docs/FAQ.md) · VPN, 인증서, 전송 재개, 링크와 이미지 게시 |
| 이미 설치한 서버를 어떻게 점검하고 업데이트하나? | [운영 인수인계](docs/HANDOFF.md) · 읽기 전용 점검, 검증 범위와 복구 절차 |

## 사용 방법

1. VPN에서 관리 화면을 열고 코드 발급을 누른다. 기본값은 30분, 파일 1개, 총 2GiB다. 코드 원문은 한 번만 표시된다.
2. 보내는 기기에서 공개 업로드 주소를 열고 코드와 파일을 선택한다. 16MiB씩 전송하며 전송 중인 브라우저에서 같은 파일을 다시 선택하면 이어 보낼 수 있다.
3. 관리 화면에서 다운로드하고 SHA-256을 확인한다. 완료 파일은 기본 48시간 뒤에 삭제된다. 진행 중인 파일은 1시간 동안 전송이 없거나 시작 후 6시간이 지나면 정리한다.
4. 공개 다운로드를 켰다면 완료 파일의 **링크 발급**을 눌러 기한과 횟수를 정한다. 주소는 발급 직후에만 복사할 수 있다. 링크를 가진 사람은 누구나 받을 수 있다. 수신자는 브라우저에서 링크를 열고 **다운로드**를 누른다.
5. 코드 폐기는 새 업로드 생성을 막는다. 링크 폐기는 해당 링크의 전송도 중단한다. **긴급 차단**은 모든 코드와 링크를 폐기하고 진행 중인 업로드를 삭제하며 공개 다운로드를 중단한다. 완료 파일은 유지된다.

공개 업로드의 TLS는 Cloudflare에서 종료된다. 공개 다운로드를 사용하면 다운로드용 HTTPS 프록시도 파일 내용을 볼 수 있다. 서버는 파일을 평문으로 저장한다. 민감한 자료는 송신 기기에서 암호화하고 검증 전까지 원본을 보관한다. 진행 중인 업로드 URL은 이어 쓰기 권한이므로 공유하지 않는다.

송수신 IP, 기기, 파일 정보, 이벤트 이력은 기본 90일 보관한다. 업로드 거부, 관리 거부, 이상 이벤트, 공개 다운로드 부분 전송은 종류별로 최근 `EVENT_CAP`건(기본 10만 건)까지 유지한다.

## 구성

| 구성요소 | 연결 | 역할 |
| --- | --- | --- |
| 업로드 페이지 | `127.0.0.1:8083` | 정적 화면과 tus 클라이언트 |
| tusd | `127.0.0.1:8080/files/` | 업로드 수신과 재개 |
| app | VPN HTTPS 8081, 내부 훅 8082, 선택적 내부 전송 8085 | 파일·코드·링크·이력, SQLite, 보관 기한, 관리 화면 |
| download (선택) | `127.0.0.1:8084/d/` | 다운로드 화면과 권한이 확인된 파일 전송 |
| 호스트 | WireGuard, Cloudflare Tunnel, systemd | 접속 제어와 서버 로그 기록 |

관리 화면은 일반 브라우저에서 열며 앱 설치나 별도 로그인이 필요 없다. VPN으로 관리 주소를 사용할 수 있는 기기는 관리자다. 기기 목록은 이력 표시용이다. 분실한 기기는 서버에서 WireGuard 피어를 폐기한다.

## 로컬 검증

Node.js 26, npm, Python 3, Docker Engine과 Compose 2.40 이상, OpenSSL이 필요하다. Windows에서는 Git for Windows의 OpenSSL 경로를 `OPENSSL` 환경변수로 지정할 수 있다. Python 호스트 스크립트 시험은 Linux에서 실행한다.

```sh
npm ci --ignore-scripts
npm test
python3 -m unittest discover -s test -p 'test_*.py'
npm run integration
docker compose --env-file .env.example config --quiet
DOWNLOAD_ORIGIN=https://download.example.org docker compose --env-file .env.example --profile download config --quiet
```

통합 시험은 별도 프로젝트와 하루 동안 유효한 루프백용 서버 인증서를 만든다. 시험 클라이언트만 이 인증서를 신뢰하며 기기의 인증서 저장소는 변경하지 않는다. 루프백 18080, 18081, 18083, 18084에만 게시한다. 다운로드 활성화와 비활성화를 모두 시험하고 종료할 때 시험용 컨테이너와 볼륨을 정리한다. 실제 서비스와 같은 Docker 호스트에서는 네트워크 이름·대역 충돌을 피하도록 동시에 실행하지 않는다.

## 이미지 게시

GitHub 저장소의 **Settings → Secrets and variables → Actions**에서 다음 세 값을 등록한다. 서버 키와 터널 토큰은 CI에 등록하지 않는다.

| 위치 | 이름 | 값 |
| --- | --- | --- |
| Variables → Repository variables | `DOCKERHUB_USERNAME` | Docker ID |
| Variables → Repository variables | `DOCKERHUB_REPOSITORY` | 계정명과 태그를 뺀 저장소 이름 |
| Secrets → Repository secrets | `DOCKERHUB_TOKEN` | Docker Hub의 읽기·쓰기 개인 액세스 토큰 |

`DOCKERHUB_TOKEN is empty`가 나오면 Repository secrets에서 이름과 등록 위치를 확인한다. 이 워크플로는 Environment secrets를 사용하지 않는다. 수정 후 Actions 실행 화면에서 **Re-run jobs → Re-run failed jobs**를 선택한다.

`main` 검증을 통과하면 Docker Hub에 커밋 해시와 `main` 태그를 게시한다. `main` 태그는 적용 대기 여부를 확인할 때만 쓴다. Actions 실행 요약에 표시된 `GIT_REV`와 `APP_IMAGE` 값을 사용한다. 서버 적용은 수동이다. GitHub의 Dependabot alerts와 security updates를 켜야 한다. 주간 보안 검사는 Node 보안 릴리스와 수정 버전이 있는 높음·치명적 이미지 취약점을 확인한다.

## 서버 설치

전용 Ubuntu 24.04 amd64 호스트, Docker와 Compose, 동작하는 WireGuard `wg0`, VPN IPv6 ULA와 두 피어가 전제다. 이 구성은 호스트의 인바운드와 패킷 전달을 기본 차단하고 Docker 서비스의 시작 조건을 변경한다. 다른 서비스를 운영 중인 서버에 그대로 적용하지 않는다. SSH 복구 경로를 먼저 시험한다.

- Lightsail에서 IPv4 TCP 22는 브라우저 SSH만, IPv4 UDP 51820은 VPN용으로 허용한다. 일반 SSH, 공인 HTTP/HTTPS 및 Docker 포트는 열지 않는다. IPv6의 방화벽도 별도로 확인한다.
- Compose에서 사용하는 `172.29.80.0/24`, `172.29.82.0/24`, `172.29.83.0/24`, `172.29.84.0/24`, `172.29.86.0/24`, `fd00:fc:81::/64`가 기존 경로와 겹치지 않는지 확인한다.
- 스크립트와 설정은 검토한 커밋에서 가져온다. 서버의 복제본은 root가 관리한다. 예시의 저장소 주소와 값은 교체한다.

```bash
sudo git clone https://github.com/OWNER/REPO.git /opt/filedrop
cd /opt/filedrop
sudo git checkout --detach "$GIT_REV"
sudo bash server/storage.sh
```

`storage.sh`는 첫 실행에 24GiB 파일을 새로 할당해 전용 ext4 루프 장치로 마운트한다. 준비 공간 28GiB와 사용하지 않는 숫자 ID 12001~12005가 필요하다. 기존 이미지나 데이터는 포맷하지 않는다. `/srv/filedrop/state`의 DB는 루트 디스크에, 업로드와 완료 파일은 전용 볼륨에 둔다. 기본 파일 한도는 10GiB, 합계 20GiB, 총 500개다.

1. `sudo python3 server/configure.py "$APP_IMAGE"`를 실행한다. `/etc/filedrop/project.env`에 이미지, VPN 주소, 기기 목록이 저장된다. 초기 두 기기는 VPN 주소 오름차순으로 Desktop, Mobile이 된다. 필요하면 이름을 수정한다.
2. [Certbot 배포 훅](#certbot-배포-훅)을 쓰면 최초 설치 시 빈 `ADMIN_ORIGIN`과 TLS 파일을 준비한다. 직접 관리한다면 `ADMIN_ORIGIN=https://admin.example.org:8081`처럼 경로와 끝의 슬래시 없이 입력하고 서버 인증서와 중간 인증서를 순서대로 담은 `/etc/filedrop/tls/fullchain.pem`과 해당 개인키 `/etc/filedrop/tls/privkey.pem`을 준비한다. 디렉터리는 root 소유와 그룹 12001, 모드 0750으로 두고 두 파일은 같은 소유자와 그룹, 모드 0640으로 제한한다. 관리 주소나 인증서가 빠지면 서비스가 시작되지 않는다.
3. 현재 세션을 유지하고 `sudo bash server/firewall.sh trial`을 실행한다. 5분 안에 **새 Lightsail 브라우저 SSH**로 접속하고 VPN 통신과 SSH 차단을 확인한다. 새 세션에서 `sudo bash /opt/filedrop/server/firewall.sh confirm`을 실행한다. 확인하지 않으면 시험 테이블이 제거된다. 시험 시 생성된 터널용 시스템 계정 `filedrop-edge`는 남는다. 방화벽은 이 계정에서 보낸 통신에만 터널용 목적지 제한을 적용한다. WAN 이름, VPN 주소 또는 전용 UID를 바꿀 때 방화벽 설정도 검토한다.
4. 관리 호스트 이름이 서버의 WireGuard 주소로 해석되게 한다. 서버에 [VPN 전용 DNS](#vpn-전용-dns)를 설정할 수 있다.
5. `sudo bash server/start.sh`로 다이제스트를 지정한 이미지만 받아 시작한다. 서버가 관리 주소에 게시한 포트와 `sudo filedrop-compose ps`를 확인한다. VPN을 켜고 브라우저에서 `ADMIN_ORIGIN`에 지정한 주소로 접속한다. `sudo bash server/timers.sh`로 1분 단위 수집과 매일 한국 시간 09시 요약을 활성화한다.
6. 공개 전 계정 MFA, 비용 알림, VPN 외부의 접근 차단, HTTPS 인증서와 파일 보관 기한을 확인한다. 서버 자격증명, 인증서, 개인키와 실제 설정은 커밋하지 않는다.

### Certbot 배포 훅

인증서 발급과 갱신 예약을 먼저 설정한다. 이 훅은 Certbot의 인증서 이름이 `filedrop-admin`이고, 인증서에 관리 호스트의 DNS 이름이 하나만 있으며, 호스트의 OpenSSL이 발급 체인을 신뢰하는 경우에 쓴다. 첫 설치 시 app은 정지 상태이고 `/etc/filedrop/tls`는 비어 있거나 없어야 한다. 실행 전 검토한 커밋과 서버의 인증서 이름을 확인한다.

```bash
cd /opt/filedrop
sudo python3 -I server/certbot_deploy.py --install
```

최초 설치 결과는 `tls=staged`다. 인증서의 DNS 이름과 포트 8081로 관리 주소를 구성한다. 기존 관리 주소가 다르면 중단한다. 앱에는 인증서 체인과 서버 개인키만 읽기 전용으로 전달한다. Certbot의 계정 키와 원본 저장소는 마운트하지 않는다. 설치 명령은 앱을 시작하거나 방화벽을 변경하지 않는다.

설치한 파일은 `/etc/letsencrypt/renewal-hooks/deploy/filedrop-admin`이다. root만 수정하고 실행할 수 있는 복사본이며 Git 업데이트가 자동으로 반영되지 않는다. 같은 경로에 내용이 다른 파일이 있으면 설치를 중단한다.

[Certbot이 갱신에 성공하면](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates) 해당 인증서의 체인과 개인키, 관리 주소를 검증한 뒤 상대 심볼릭 링크를 전환한다. 파일이 같으면 `tls=unchanged`로 끝난다. app이 실행 중이면 해당 컨테이너만 재시작하고 VPN 주소에서 새 인증서를 확인한다. 이때 진행 중인 전송이 끊길 수 있다. 확인에 실패하면 이전 파일로 되돌리고 재시작을 시도한다. app이 정지 상태면 파일만 준비한다.

아래 명령은 현재 발급본을 다시 적용한다. 새 인증서를 요청하지 않는다. 갱신 작업 로그와 앱에서 제공하는 인증서도 확인한다.

```bash
sudo env RENEWED_LINEAGE=/etc/letsencrypt/live/filedrop-admin /etc/letsencrypt/renewal-hooks/deploy/filedrop-admin
```

### VPN 전용 DNS

Ubuntu 24.04에서 `systemd-resolved`를 사용하고 서버의 WireGuard 주소에 TCP·UDP 53번 포트가 비어 있을 때 쓴다. 먼저 호스트 방화벽을 확정한다. DNS 요청은 `wg0`에서 서버의 VPN 주소로 오는 것만 허용한다. Lightsail에 53번 규칙을 추가하거나 공개 DNS에 내부 주소를 등록할 필요가 없다.

```bash
cd /opt/filedrop
sudo python3 -I server/vpn_dns.py install
```

`project.env`의 `ADMIN_ORIGIN`과 `VPN_ADDR`로 `/etc/hosts`에 한 줄을 추가하고 `/etc/systemd/resolved.conf.d/80-filedrop.conf`에 [DNSStubListenerExtra](https://manpages.ubuntu.com/manpages/noble/man5/resolved.conf.5.html)를 설정한다. 기존 이름이나 설정이 충돌하면 중단한다. DNS 서비스 재시작 동안 서버의 이름 조회가 잠시 끊길 수 있다. 설치 후 TCP·UDP 리스너와 로컬 주소 조회를 확인한다. 검증에 실패하면 이번 변경을 되돌리고 서비스 재시작을 시도한다. 최초 성공 시 `dns=installed`, 같은 설정으로 재검사하면 `dns=unchanged`가 나온다.

- Windows에서는 관리 호스트의 정확한 이름 하나만 VPN DNS로 보내도록 [NRPT 규칙](https://learn.microsoft.com/powershell/module/dnsclient/add-dnsclientnrptrule) 하나를 설정할 수 있다. 호스트명 앞에 점을 붙이지 않는다.
- 안드로이드에서는 WireGuard 터널의 DNS 서버에 서버 VPN 주소를 넣고 포함할 앱으로 관리용 브라우저만 선택한다. 선택한 앱의 다른 도메인 조회도 이 서버와 상위 DNS를 거칠 수 있다. 브라우저가 별도 보안 DNS를 쓰면 관리 주소가 해석되지 않을 수 있다.
- 양쪽 모두 피어의 `AllowedIPs`는 서버 VPN 주소 하나(`/128`)로 시작한다. VPN 연결 후 관리 이름의 AAAA 응답이 그 주소와 일치하는지 확인한다. 특정 회선이나 브라우저에서만 이름 조회에 실패하면 [연결과 인증서 문답](docs/FAQ.md#연결과-인증서)을 참고한다. 앱 기동 후에는 인증서 경고 없이 접속되는지, VPN을 끄면 새로 연결할 수 없는지 시험한다.

제거할 때는 기기의 DNS 설정을 먼저 되돌린 뒤 `sudo python3 -I server/vpn_dns.py remove`를 실행한다. 이 명령은 관리 항목과 리스너 설정을 제거하고 DNS 서비스를 재시작한다. 방화벽과 인증서 설정은 유지한다.

### 공개 업로드

Cloudflare에서 원격 관리 터널을 만들고 업로드 호스트의 경로를 다음 순서로 설정한다.

| 우선순위 | 경로 | 원본 서비스 |
| --- | --- | --- |
| 1 | `^/files/.*` | `http://127.0.0.1:8080` |
| 2 | 나머지 경로 | `http://127.0.0.1:8083` |

공개 업로드 주소에 캐시 우회 규칙을 둔다. 같은 호스트에 관리 경로나 임의 포트로 연결하는 별도 규칙을 두지 않는다. `server/cloudflare.sh`는 Cloudflare APT 키의 해시를 대조하고 지정 버전을 설치한 뒤 고정한다. 토큰은 숨김 입력으로 전달한다.

```bash
cd /opt/filedrop
sudo bash server/cloudflare.sh install
sudo bash server/cloudflare.sh token
sudo bash server/cloudflare.sh start
```

외부 기기에서 작은 시험 파일로 코드 오류, 정상 업로드, 이어 올리기와 다운로드 해시 일치를 확인한다. `sudo systemctl is-active filedrop-tick.timer filedrop-daily.timer`로 타이머를 점검한다.

### 공개 다운로드 (선택)

기본 설정에서는 `DOWNLOAD_ORIGIN`이 비어 있다. 이때 app은 다운로드 전용 내부 포트를 열지 않고 링크 발급을 거부한다. 서버에서 app, tusd, 업로드 페이지 세 개만 실행한다.

관리와 업로드에 쓰지 않는 전용 이름을 고른다. `/etc/filedrop/project.env`의 `DOWNLOAD_ORIGIN`을 `https://download.example.org` 형태로 지정한다. 경로, 끝 슬래시, 따옴표는 넣지 않는다. 아래 두 방식 중 한 가지를 골라 `DOWNLOAD_PROXY`를 설정한다. 각 방식은 지정한 IP 헤더 하나만 사용한다. 유효한 접속자 IP가 없으면 파일 전송을 거부한다.

#### Cloudflare Tunnel로 작은 일반 파일 공유

[공개 터널 안내](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/)와 [약관](https://www.cloudflare.com/service-specific-terms-application-services/)에 따르면 Free·Pro·Business에서 동영상과 대용량 파일 제공에는 지정 유료 서비스가 필요하다. [캐시 한도](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)로 다운로드 허용 크기를 판단할 수 없다. 파일 종류와 크기는 링크를 발급하는 사람이 확인한다. 동영상과 대용량 파일은 VPN에서 직접 받거나 해당 전송이 허용된 별도 서비스를 사용한다.

1. `DOWNLOAD_PROXY=cloudflare`로 설정하고 `/opt/filedrop`에서 `sudo bash server/start.sh`를 실행한다. `download`가 정상 상태인지 확인한다.
2. `sudo bash server/firewall.sh download-on`을 실행한다. 터널 전용 계정의 로컬 TCP 8084 연결을 허용한다. 서버에 공인 포트를 열지 않는다. 기존 방화벽 파일의 규칙이 저장소와 다르면 중단한다.
3. 같은 터널에 다운로드 전용 호스트와 경로 `^/d/.*`를 추가한다. 서비스는 `http://127.0.0.1:8084`로 지정한다. HTTPS를 사용하고 이 호스트의 캐시를 우회한다. [Cloudflare가 설정하는 `CF-Connecting-IP`](https://developers.cloudflare.com/fundamentals/reference/http-headers/)를 유지한다. 방문자 IP를 지우거나 바꾸는 규칙을 적용하지 않는다.
4. 다운로드 경로를 끌 때는 해당 호스트의 경로를 제거하고 `sudo bash server/firewall.sh download-off`로 허용 규칙을 제거한다. `sudo systemctl stop cloudflared`는 이 터널의 업로드와 다운로드를 함께 중단한다.

#### 별도 HTTPS 프록시 사용

`DOWNLOAD_PROXY=direct`가 기본값이다. 신뢰하는 로컬 프록시에서 클라이언트가 보낸 `X-Real-IP`를 검증한 실제 접속 IP 한 개로 덮어쓴다. `/d/`와 그 하위 경로만 `http://127.0.0.1:8084`로 전달한다. `Origin`, `Cookie`, `Set-Cookie`, `Range`, `If-Range`와 응답 상태를 유지한다. 캐시, 응답 버퍼링, 본문 및 쿠키 로깅은 끄고 연결 종료를 즉시 전달한다. `sudo bash server/start.sh`로 기동한다. 터널 계정에 8084 권한을 주지 않는다. 이 프록시는 업로드 터널과 별도로 중단한다.

#### 확인 및 종료

작은 시험 파일로 실제 수신 IP, 부분 요청, 1회 완료 후 재사용 거부, 링크 폐기와 만료를 확인한다. 다운로드 기능을 비활성화하려면 링크를 폐기하고 외부 경로를 닫은 뒤 `DOWNLOAD_ORIGIN=`으로 비워 시작 스크립트를 다시 실행한다. 다운로드 컨테이너는 파일이나 DB를 마운트하지 않는다. app이 링크를 검증하고 지정한 파일의 허용된 구간만 보낸다.

기본값은 30분(`LINK_TTL=1800`), 1회(`LINK_USES=1`)이며 발급 시 최대 24시간, 10회(`MAX_LINK_USES=10`)까지 지정할 수 있다. 파일 보관 기한이 더 짧으면 그때까지다. 주소의 `#` 뒤에 있는 무작위 값은 서버 DB에 해시만 저장된다. 미리보기나 `HEAD` 요청은 횟수를 쓰지 않는다.

- 링크마다 한 번에 한 전송만 가능하다. 새 요청과 이어받기를 시작할 때 기한을 확인한다. 진행 중인 전송은 만료 뒤에도 이어진다.
- 부분 전송은 겹치는 바이트를 한 번만 합쳐 전체 구간 전송이 끝났을 때 1회로 센다. 완료 기준은 다운로드 컨테이너에서 응답 전송을 마친 시점이다. 사용자 기기의 저장 성공 여부는 확인할 수 없다.
- 전송량 한도는 파일 크기 × (허용 횟수 + 1)이다. 중복·중단된 구간과 전송을 위해 미리 읽은 데이터도 차감한다. 요청 시 해당 구간의 크기를 먼저 예약하므로 비정상 종료 시 예약분이 남을 수 있다. 남은 한도보다 큰 요청은 거부한다.

## 운영

- 새 이미지가 있어도 자동으로 교체하지 않는다. 진행 중인 전송을 확인한 뒤 새 Git 커밋을 검토하고 서버 복제본을 해당 리비전으로 이동한다. `project.env`의 `APP_IMAGE`를 검증된 다이제스트로 갱신하고 `sudo bash /opt/filedrop/server/start.sh`를 실행한다. 호스트 스크립트와 systemd, 방화벽 변경은 별도 검토 후 적용한다.
- 업데이트 전에 이전 리비전과 다이제스트를 보관한다. 데이터 형식 변경 여부를 확인한 후 필요한 경우 같은 절차로 되돌린다.
- Ubuntu 보안 업데이트만 자동 적용하고 재부팅은 수동으로 한다. Cloudflare APT 키 또는 고정 버전이 달라졌으면 새 배포본을 검증하고 고정값을 갱신한다.
- VPN의 **서버·보안**에서 디스크 사용률, 가동 컨테이너 수, 현재 컨테이너의 자동 재시작 누계, 재부팅 대기 일수를 확인한다. 매일 한국 시간 09시에는 24시간 동안 보안 패치 오류와 메모리 부족 종료가 발생했는지 확인하고 설정한 이미지와 Docker Hub의 `main`을 비교한다. 수집 실패는 항목별로 표시한다. 1분 점검은 3분, 일일 점검은 26시간이 지나면 지연을 알린다.
- 서버 인증서 유효기간의 1/3(최대 90일)이 남으면 관리 화면과 일일 요약에서 경고한다. 1/10(최대 30일)이 남으면 긴급으로 표시한다. 각 기준은 일 단위로 올림한다. 인증서 교체 후 `sudo filedrop-compose restart app`을 실행하고 브라우저에서 새 인증서를 확인한다.
- 1분 타이머는 이상 이벤트와 새 VPN 접속지, 미등록 기기, 일일 요약 실패를 종류별로 시간당 한 번까지 서버 로그에 기록한다. 일일 요약에는 최근 24시간의 활동 건수와 서버 상태가 포함된다. 기기로 전송되는 알림은 없다.

```sh
sudo journalctl -u filedrop-tick.service -u filedrop-daily.service --since yesterday --no-pager
```
