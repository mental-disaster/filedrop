# Filedrop

VPN 기기에서 일회성 업로드 코드를 발급하고 다른 기기의 브라우저에서 파일을 보낸다. 관리 화면은 WireGuard를 통해서만 접근한다. 개인용 임시 저장소이며 장기 보관과 백업은 제공하지 않는다.

## 사용 방법

1. VPN에서 관리 화면을 열고 코드 발급을 누른다. 기본값은 30분, 파일 1개, 총 2GiB다. 코드 원문은 한 번만 표시된다.
2. 보내는 기기에서 공개 업로드 주소를 열고 코드와 파일을 선택한다. 16MiB씩 전송하며 전송 중인 브라우저에서 같은 파일을 다시 선택하면 이어 보낼 수 있다.
3. 관리 화면에서 다운로드하고 SHA-256을 확인한다. 완료 파일은 기본 48시간 뒤에 삭제된다. 진행 중인 파일은 1시간 동안 전송이 없거나 시작 후 6시간이 지나면 정리한다.
4. 코드 폐기는 추가 업로드 생성을 막는다. 긴급 차단은 모든 활성 코드 폐기와 진행 중인 업로드 취소를 함께 실행한다. 공개 접속 전체를 닫으려면 서버에서 `sudo systemctl stop cloudflared`를 실행한다.

공개 구간의 TLS는 Cloudflare에서 종료된다. 서버는 파일을 평문으로 저장한다. 민감한 자료는 송신 기기에서 암호화하고, 검증 전까지 원본을 보관한다. 진행 중인 업로드 URL은 이어 쓰기 권한이므로 공유하지 않는다. 송수신 IP, 기기, 파일 정보, 이벤트 이력은 기본 90일 보관한다.

## 구성

| 구성요소 | 연결 | 역할 |
| --- | --- | --- |
| 업로드 페이지 | `127.0.0.1:8083` | 정적 화면과 tus 클라이언트 |
| tusd | `127.0.0.1:8080/files/` | 업로드 수신과 재개 |
| app | VPN HTTPS 8081, 내부 훅 8082 | 파일·코드·이력, SQLite, 보관 기한, 관리 PWA |
| push | 일회성 컨테이너 | 알림 서명과 Web Push 암호화 |
| 호스트 | WireGuard, Cloudflare Tunnel, systemd | 접속 제어와 알림 수집 |

관리 화면에는 로그인 절차가 없다. VPN으로 관리 주소를 사용할 수 있는 기기는 관리자다. 기기 목록은 이력 표시용이다. 분실한 기기는 서버에서 WireGuard 피어를 폐기한다.

## 로컬 검증

Node.js 26, npm, Python 3, Docker Engine과 Compose 2.40 이상, OpenSSL이 필요하다. Windows에서는 Git for Windows의 OpenSSL 경로를 `OPENSSL` 환경변수로 지정할 수 있다. Python 호스트 스크립트 시험은 Linux에서 실행한다.

```sh
npm ci --ignore-scripts
npm test
python3 -m unittest discover -s test -p 'test_*.py'
npm run integration
docker compose --env-file .env.example --profile notify config --quiet
```

통합 시험은 별도 프로젝트와 폐기용 인증서를 만든다. 로컬 18080, 18081, 18083에만 게시하고 종료할 때 시험용 컨테이너와 볼륨을 정리한다. 실제 서비스와 같은 Docker 호스트에서는 네트워크 이름·대역 충돌을 피하도록 동시에 실행하지 않는다.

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
- Compose에서 사용하는 `172.29.80.0/24`, `172.29.82.0/24`, `172.29.83.0/24`, `172.29.85.0/24`, `fd00:fc:81::/64`가 기존 경로와 겹치지 않는지 확인한다.
- 스크립트와 설정은 검토한 커밋에서 가져온다. 서버의 복제본은 root가 관리한다. 예시의 저장소 주소와 값은 교체한다.

```bash
sudo git clone https://github.com/OWNER/REPO.git /opt/filedrop
cd /opt/filedrop
sudo git checkout --detach "$GIT_REV"
sudo bash server/storage.sh
```

`storage.sh`는 첫 실행에 24GiB 파일을 새로 할당해 전용 ext4 루프 장치로 마운트한다. 준비 공간 28GiB와 사용하지 않는 숫자 ID 12001~12005가 필요하다. 기존 이미지나 데이터는 포맷하지 않는다. `/srv/filedrop/state`의 DB는 루트 디스크에, 업로드와 완료 파일은 전용 볼륨에 둔다. 기본 파일 한도는 10GiB, 합계 20GiB, 총 500개다.

1. [개인 CA와 인증서 발급](ca/README.md)을 완료한다. 서버의 `keys.sh`가 알림 키도 생성한다.
2. `sudo python3 server/configure.py "$APP_IMAGE"`를 실행하고 공개 업로드 주소를 현장에서 입력한다. 실제 도메인, 주소, 기기 이름은 `/etc/filedrop/project.env`에서만 관리한다. 초기 두 기기는 VPN 주소 오름차순으로 Desktop, Mobile이 된다. 필요하면 이름을 수정한다.
3. 현재 세션을 유지하고 `sudo bash server/firewall.sh trial`을 실행한다. 5분 안에 **새 Lightsail 브라우저 SSH**로 접속하고 VPN 통신과 SSH 차단을 확인한다. 새 세션에서 `sudo bash /opt/filedrop/server/firewall.sh confirm`을 실행한다. 확인하지 않으면 시험 테이블이 제거된다. WAN 이름, VPN 주소 또는 전용 UID를 바꿀 때 방화벽 설정도 검토한다.
4. `sudo bash server/start.sh`로 다이제스트를 지정한 이미지만 받아 시작한다. 서버가 관리 주소에 게시한 포트와 `sudo filedrop-compose ps`를 확인한다. VPN을 켜고 `https://[VPN주소]:8081/`로 접속한다. `sudo bash server/timers.sh`로 1분 단위 수집과 매일 한국 시간 09시 요약을 활성화한다. 관리 화면에서 알림을 등록해 시험한다.
5. 공개 전 계정 MFA, 비용 알림, VPN 외부의 접근 차단, HTTPS 인증서와 파일 보관 기한을 확인한다. 서버 자격증명, 알림 키, CSR, 실제 설정은 커밋하지 않는다.

### 공개 입구

Cloudflare에서 원격 관리 터널을 만들고 같은 호스트의 경로를 다음 순서로 설정한다. 공개 호스트명만 DNS에 등록한다.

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

외부 기기에서 작은 시험 파일로 코드 오류, 정상 업로드, 이어 올리기와 다운로드 해시 일치를 확인한다. `sudo systemctl is-active filedrop-tick.timer filedrop-daily.timer`로 타이머를 점검한다. 기기에 표시되는 알림은 기기 설정과 푸시 서비스 가용성에 영향을 받는다.

## 운영

- 새 이미지가 있어도 자동으로 교체하지 않는다. 진행 중인 전송을 확인한 뒤 새 Git 커밋을 검토하고 서버 복제본을 해당 리비전으로 이동한다. `project.env`의 `APP_IMAGE`를 검증된 다이제스트로 갱신하고 `sudo bash /opt/filedrop/server/start.sh`를 실행한다. 호스트 스크립트와 systemd, 방화벽 변경은 별도 검토 후 적용한다.
- 업데이트 전에 이전 리비전과 다이제스트를 보관한다. 데이터 형식 변경 여부를 확인한 후 필요한 경우 같은 절차로 되돌린다.
- Ubuntu 보안 업데이트만 자동 적용하고 재부팅은 수동으로 한다. Cloudflare APT 키 또는 고정 버전이 달라졌으면 새 배포본을 검증하고 고정값을 갱신한다.
- `/etc/filedrop/signing`에는 알림 서명 키만 둔다. DB와 파일을 푸시 컨테이너에 마운트하지 않는다. 호스트가 푸시 서비스 이름을 확인하고 전달할 때만 임시 컨테이너를 실행한다.
- 푸시 연락처는 공개 업로드 주소다. 실시간 수신을 보장하지 않으므로 일일 알림을 받지 못하면 타이머와 구독 상태를 확인한다. 상태와 이벤트 API 및 다운로드는 서비스 워커 캐시에 저장하지 않는다.
