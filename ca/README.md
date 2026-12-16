# 관리 화면 인증서

개인 CA는 PC의 암호화된 이동식 저장 장치에서 만든다. 서버는 서버 개인키만 생성하고 PC에는 CSR만 전달한다. 채팅이나 저장소에 PEM 파일을 올리지 않는다.

## 최초 발급

1. 서버에서 `sudo bash /opt/filedrop/server/keys.sh`를 실행한다. 출력한 CSR의 시작 줄과 끝 줄을 포함해 PC의 CA 작업 폴더에 `server.csr`로 옮긴다. 요청 해시도 확인해 둔다. 서버 개인키와 알림 서명 키는 출력하지 않는다.
2. Windows에서 Git Bash로 서비스 저장소를 연다. 다음은 문서용 예시다. 저장 장치 경로와 서버 VPN 주소를 맞춘다. 암호는 명령 인수나 환경변수로 보내지 않고 OpenSSL 프롬프트에 직접 입력한다.

```bash
ca_dir=/e/filedrop-ca
read -rp '서버 VPN IPv6 주소 입력 ' vpn
bash ca/init.sh "$ca_dir" "$vpn"
bash ca/issue.sh "$ca_dir"
```

`fc` 또는 `fd`로 시작하는 VPN 내부 IPv6 주소를 대괄호와 접두사 길이 없이 입력한다. 서명 전 PC에 표시된 CSR 해시가 서버에서 본 값과 다르면 중단한다.

3. PC의 `ca.crt`와 `server.crt` 두 공개 인증서만 브라우저 SSH로 옮긴다. 다른 사람이 쓸 수 없는 디렉터리에서 실행한다.

```bash
umask 077
mkdir -p "$HOME/filedrop-cert"
cd "$HOME/filedrop-cert"
cat >ca.crt <<'CERT'
여기에 CA 공개 인증서 전체를 붙여넣기
CERT
cat >server.crt <<'CERT'
여기에 서버 공개 인증서 전체를 붙여넣기
CERT
sudo bash /opt/filedrop/server/install-cert.sh ca.crt server.crt
```

4. 서버가 출력한 CA SHA-256 지문과 PC의 `openssl x509 -in "$ca_dir/ca.crt" -noout -fingerprint -sha256` 결과를 비교한다. 관리 기기에는 지문을 확인한 `ca.crt`만 설치한다. Windows는 현재 사용자 신뢰할 수 있는 루트 인증 기관을 사용한다. Android는 CA 인증서 설치 메뉴를 사용한다. 개인키는 어느 기기에도 설치하지 않는다.
5. 저장 장치를 분리하고 안전하게 보관한다. VPN을 켜고 관리 주소에 인증서 경고 없이 접속되는지 확인한다. 경고를 무시한 상태로 사용하지 않는다.

CA는 경로 길이 0, 이름 제약은 서버 VPN IP에만 맞춰 발급한다. 클라이언트가 신뢰 기준점에 붙은 확장을 적용하는지는 브라우저와 OS별로 다를 수 있다. 암호화와 오프라인 보관을 유지한다.

## 갱신

CA를 다시 만들지 않는다. 서버에서 `keys.sh`를 실행하면 기존 키를 유지하고 CSR을 다시 만든다. 기존 서버 인증서와 CSR을 별도 폴더에 보관하고 새 CSR로 `issue.sh`만 다시 실행한다. 3번과 4번을 반복하고 `sudo /usr/local/sbin/filedrop-compose restart app`으로 새 인증서를 읽힌다. 앱의 알림과 보안에서 새 만료일을 확인한다.

CA 키가 유실되거나 의심스러우면 기존 CA를 신뢰 목록에서 제거하고 별도 폴더에서 새 CA를 만든다. 기기를 잃어버렸다면 서버의 WireGuard 피어도 제거한다.
