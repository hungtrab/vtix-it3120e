# Kế hoạch: BTL IT3120E – **VTix, nền tảng bán vé sự kiện (kiểu Ticketbox)**

> Tài liệu kế hoạch chốt cuối cho nhóm 5 người (A là trưởng nhóm, B, C, D, E). Hạn nộp dự kiến: **22/12/2026**. Mọi đường dẫn trong kế hoạch đều tương đối theo thư mục dự án hiện tại (`/home/hungchan/Work/20261/sys/project`).

## Bối cảnh & định vị đề tài

- **Mục tiêu:** Xây dựng hồ sơ phân tích – thiết kế hệ thống hoàn chỉnh (bám sát IT3120E và [group-project-guideline.docx](../slide/group-project-guideline.docx)) kèm bản **demo mô phỏng có CSDL thật** cho nền tảng bán vé sự kiện trực tuyến **VTix**.
- **Vì sao đề tài đạt độ khó cao mà không vướng bài toán hạ tầng lưu trữ:**
  - *Bài toán lõi là ghi đồng thời (high-concurrency OLTP), không phải lưu trữ PB:* dữ liệu giao dịch nhỏ–vừa (~25–35 GB/năm tính cả index & bloat), một cụm PostgreSQL (Primary + Replica) + Object Storage là đủ cho 10 năm (xem ADR-007).
  - *Khớp trực tiếp kiến thức môn học:* `l05` tr.39 (Event-driven) và tr.40 (Space-based) trích từ Richards & Ford — sách dùng chính **hệ thống bán vé concert** làm ví dụ kinh điển cho Space-based Architecture.
  - *AS-IS có bằng chứng thực tế:* đợt bán vé concert *Anh Trai Vượt Ngàn Chông Gai* có ~155.000 người xếp hàng; khách đã bị trừ tiền vẫn gặp lỗi hủy vé / "hết vé", tiền kẹt nhiều giờ; trang bán vé sập ngay giây đầu mở bán ([Lao Động 1](https://news.laodong.vn/giai-tri/trang-ban-ve-anh-trai-vuot-ngan-chong-gai-sap-sau-1-giay-1420286.ldo), [Lao Động 2](https://news.laodong.vn/giai-tri/khan-gia-gap-rac-roi-bi-loi-ve-concert-anh-trai-vuot-ngan-chong-gai-1435228.ldo)). Ứng dụng soát vé Ticketbox hỗ trợ quét offline ([App Store](https://apps.apple.com/us/app/ticketbox-event-manager/id986830728)) và có cơ chế bán lại vé.
  - *Độ phức tạp đủ sâu:* hội tụ 5 bài toán khó kinh điển: (1) flash-sale 150k–250k người chờ, (2) chống bán trùng đa lớp cho cả ghế ngồi lẫn khu đứng, (3) bảo đảm nhất quán tài chính khi webhook trễ/trùng/mất, (4) đánh đổi CAP (AP) khi soát vé mất mạng bằng chữ ký bất đối xứng Ed25519, (5) chống đầu cơ/phe vé và quyết toán có giữ tiền ký quỹ (escrow T+7).
- **Thương hiệu:** Tên riêng **VTix**, giao diện/logo tự thiết kế, sự kiện và nghệ sĩ hư cấu. Ticketbox chỉ trích dẫn ở phần hiện trạng (AS-IS) và tài liệu tham khảo.
- **Tư liệu môn học (chỉ đọc):** `../slide/l00–l05` và `../slide/group-project-guideline.docx`.

---

## Phạm vi & phân công nhóm (đã cân bằng tải)

**Actor người:** `Guest`, `Customer` (kế thừa `Guest`), `Organizer`, `GateStaff`, `PlatformAdmin`.
**Actor hệ thống ngoài:** `PaymentGateway` (VNPay/MoMo/ZaloPay), `EmailSmsService`, `BankingSystem` (quyết toán cho BTC), `CaptchaService`.

| Gói | UC | Tên | Actor chính | Phụ trách |
|---|---|---|---|---|
| Event Setup | UC01 | Tạo và gửi duyệt sự kiện (sơ đồ chỗ, khu, loại vé, đợt mở bán, giới hạn mua) | Organizer | D |
| | UC02 | Duyệt và công bố sự kiện | PlatformAdmin | D |
| | UC03 | Quản lý mã giảm giá và vé giữ riêng cho nhà tài trợ | Organizer | D |
| Discovery | UC04 | Duyệt và tìm sự kiện | Guest | B |
| | UC05 | Xem sự kiện và số chỗ còn theo thời gian thực | Guest | B |
| Sales (lõi) | UC06 | Vào phòng chờ ảo | Customer | A |
| | **UC07** | **Chọn và giữ chỗ** *(làm đủ 7 sản phẩm trong báo cáo)* | Customer | **A** |
| | **UC08** | **Thanh toán** *(có sequence ca callback về muộn)* | Customer | **C** |
| Tickets | UC09 | Xem và xuất trình vé điện tử (QR) | Customer | B |
| | UC10 | Chuyển nhượng vé | Customer | C |
| | UC11 | Bán lại vé chính thức (giá ≤ mệnh giá) | Customer | C |
| Operations | UC12 | Hủy hoặc dời sự kiện và hoàn tiền hàng loạt | Organizer | E |
| | **UC13** | **Soát vé tại cổng (cả khi mất mạng)** *(có sequence ca offline/sync)* | GateStaff | **E** |
| | UC14 | Báo cáo doanh thu và quyết toán cho ban tổ chức | Organizer | E |
| Identity | UC15 | Đăng ký và đăng nhập (OTP qua số điện thoại) | Guest | B |
| | UC-I01 | Kiểm tra quyền mua (`<<include>>` từ UC07/UC08: token phòng chờ, giới hạn 4 vé/tài khoản, tuổi) | – | A |

**Phân công phần chung (cân bằng Bus Factor):**
- **A (Trưởng nhóm):** Glossary, so sánh phong cách kiến trúc, ADR-001/002/003, Component & Process view, lõi demo (`waiting-room`, `sales-pu`, `data-writer`, `load_test`), gộp báo cáo.
- **B:** Chương 2 (2.1 Cơ cấu tổ chức, Business UC, AS-IS/TO-BE "Mở bán vé", Domain Model), NFR, **ADR-007** (lưu trữ & năng lực tải), giao diện `buyer.html`.
- **C:** State machine `Order`, **ADR-004** (outbox/idempotency), **ADR-005** (thanh toán), demo `order-service`, `payment-fake`, `reconciler`, `ticket-service`.
- **D:** State machine `Event`, **Deployment view** (Cloud Baseline/Flash-sale + mạng LAN tại địa điểm), mục **4.2 Các kỹ thuật thiết kế (Design Patterns)**, giao diện `organizer.html` & `console.html`.
- **E:** State machine `Ticket` & `QueueEntry`, **ADR-006** (soát vé offline), Package diagram + chỉ số coupling, demo `checkin-service` & `gate.html`, slide thuyết trình.

---

## Danh mục 31 tình huống biên → `docs/edge-cases.md`

Mỗi tình huống được truy vết tới UC, BR/ADR và test/kịch bản demo.

| # | Tình huống | Cách xử lý (đã chuẩn hóa kỹ thuật) | Nguồn |
|---|---|---|---|
| **Phòng chờ** |||
| C01 | Hàng nghìn người vào trước giờ mở bán | Phòng chờ trước giờ mở; **xáo ngẫu nhiên** thứ tự lúc mở (công bằng, không thắng nhờ bấm nhanh) | UC06, ADR-002 |
| C02 | Một tài khoản mở nhiều tab/thiết bị | Mỗi tài khoản giữ **1 vị trí duy nhất** trong trạng thái hàng chờ (Redis); mọi tab dùng chung vị trí đó | BR, UC06 A1 |
| C03 | Bot hoặc nhiều tài khoản ảo | CAPTCHA (Turnstile) khi vào hàng, tài khoản xác minh SĐT, rate limit theo IP/tài khoản | UC15, ADR-002 |
| C04 | Đóng tab rồi quay lại | Lưu `last_seen` trong trạng thái hàng chờ; giữ vị trí **5 phút**, quá hạn thì loại | UC06 A2 |
| C05 | Token vào bán bị chia sẻ hoặc đánh cắp | Admission token ký số (HMAC/Ed25519), gắn `userId` + `jti`, dùng 1 lần (đánh dấu đã dùng trong Redis), hạn 10 phút | UC-I01, ADR-002 |
| C06 | Hết vé khi còn người trong hàng | Báo "tạm hết vé"; vé hết hạn giữ được nhả lại và tiếp tục xả người kế tiếp | UC06 E1 |
| C07 | Node dịch vụ phòng chờ sập | **Stateless app tier + externalized replicated state (Redis Cluster)**: khởi động lại / chuyển node app không mất thứ tự hàng chờ, không mất anti-replay `jti` hay thời hạn 5 phút | ADR-002 |
| **Giữ chỗ** |||
| C08 | Hai người bấm cùng một ghế trong cùng mili giây | Giữ chỗ nguyên tử tại PU chủ phụ trách khu (zone); người thua nhận gợi ý ghế trống gần nhất | UC07 E1, ADR-003 |
| C09 | Vượt giới hạn 4 vé qua nhiều đơn | Đếm tổng `vé đang giữ + vé đã mua` theo `(userId, eventId)` | UC-I01, BR |
| C10 | Hết hạn giữ chỗ (7 phút) khi đang điền thông tin | Trả ghế về kho PU, chuyển đơn sang `Expired`, thông báo người dùng | UC07 A3, `Order` |
| C11 | Khu đứng (General Admission, không số ghế) | Bộ đếm số lượng giảm nguyên tử trong PU + lớp chặn DB `CHECK (sold_count <= capacity)` (hoặc cấp sẵn `slot_no` `1..capacity`) | UC07 A1, ADR-003 |
| C12 | Node lưu trữ trong bộ nhớ (PU chủ) chết giữa lúc bán | `SeatHold` được replicate sang PU dự phòng để nhận tiếp; nếu mất hold trước khi trả tiền thì khách chọn lại. Khi chốt đơn `Paid/Issued`, ghi **đồng bộ** vào PostgreSQL có `UNIQUE(event_id, seat_id)` (active) để tuyệt đối không bán trùng | ADR-003 |
| **Thanh toán** |||
| C13 | Tiền đã trừ nhưng callback về sau khi hết hạn giữ *(đúng sự cố trên báo)* | Chuyển `Held → PaymentPending` bằng **CAS nguyên tử** (tối đa **1 đơn `PaymentPending`/tài khoản**), gia hạn giữ tối đa **10 phút** (tổng ≤ 17 phút, chống bot khóa kho vé). Nếu callback vẫn về muộn sau khi đã `Expired`: còn ghế thì xuất vé, hết ghế thì hoàn tiền tự động và báo khách. **Không bao giờ bỏ rơi ca "đã trừ tiền mà không có vé"** | UC08 E2, ADR-005 |
| C14 | Callback gửi trùng | Idempotent theo `orderId` + `gatewayTxnId` (unique constraint) | ADR-004/005 |
| C15 | Callback không bao giờ về | Reconciler job truy vấn trạng thái cổng mỗi phút cho các đơn `PaymentPending` quá ngưỡng | ADR-005 |
| C16 | Khách trả tiền 2 lần cho một đơn (hai tab) | Khoản hợp lệ thứ nhất chốt đơn; khoản thứ hai hoàn tiền tự động | UC08 A2 |
| C17 | Hai người dùng lượt cuối của một mã giảm giá | Giảm bộ đếm lượt dùng nguyên tử (`UPDATE ... WHERE used < max_uses`) | UC03, UC08 |
| C18 | Email/SMS gửi lỗi | Vé vẫn hiện ngay ở mục "Vé của tôi"; gửi lại qua hàng đợi Outbox với exponential backoff | UC09, ADR-004 |
| **Sau khi mua** |||
| C19 | Chuyển vé cho người chưa có tài khoản | Lời mời nhận có hạn 48 giờ, nhưng **tự động hủy tại mốc khóa T−24h trước giờ diễn**; quá hạn trả về người gửi | UC10 A1, BR |
| C20 | Người gửi chụp màn hình QR rồi mới chuyển | QR chứa `ticketId` + `version` ký Ed25519; chuyển vé tăng `version` và vô hiệu bản cũ | UC10, UC13 |
| C21 | Đăng bán lại rồi vẫn cố vào cổng bằng QR cũ | Vé ở trạng thái `Listed` thì QR vô hiệu; bán xong cấp vé mới cho người mua; chưa bán được thì tự gỡ niêm yết tại **T−24h** và trả về chủ cũ | UC11, `Ticket` |
| C22 | Phe vé đẩy giá | Giá bán lại ≤ mệnh giá gốc; tiền thanh toán cho người bán giữ lại tới sau khi sự kiện diễn ra | UC11, BR |
| **Tại cổng** |||
| C23 | Hai cổng cùng mất mạng và cùng quét một vé | Chọn **Availability hơn Consistency (AP — đánh đổi CAP)** để không tắc cổng. Giảm rủi ro: (1) vé khu nào chỉ vào cổng khu đó, (2) **đóng băng toàn bộ chuyển nhượng & bán lại tại T−24h** để snapshot offline nhất quán, (3) phát hiện quét trùng ngay khi đồng bộ và cảnh báo an ninh | UC13, ADR-006 |
| C24 | QR giả | Máy quét xác thực chữ ký số offline bằng public key (Ed25519) nạp sẵn | ADR-006 |
| C25 | Mất máy quét | Thu hồi token thiết bị từ xa; snapshot danh sách vé trên thiết bị được mã hóa (AES-256) | UC13 E3 |
| C26 | Vé sai ngày/sự kiện; ra rồi vào lại | Từ chối kèm mã lý do rõ ràng; cho phép re-entry theo cấu hình của BTC | BR |
| **Vòng đời sự kiện & tài chính** |||
| C27 | Hủy show | Saga hoàn tiền hàng loạt theo lô (tôn trọng rate limit cổng thanh toán), hủy toàn bộ tin bán lại và lời mời chuyển vé | UC12, ADR-004 |
| C28 | Dời ngày | Vé giữ nguyên hiệu lực; khách được yêu cầu hoàn tiền trong 7 ngày kể từ lúc thông báo dời | UC12 A1 |
| C29 | Sửa sơ đồ chỗ khi đã mở bán | Cấm sửa khu đã có vé giữ/bán; sơ đồ chỗ có số phiên bản (`layoutVersion`) | UC01, BR |
| C30 | Đã quyết toán cho BTC rồi mới hủy show | Chỉ quyết toán sau **ngày diễn thực tế 7 ngày (`T_actual + 7`)**; nếu dời ngày thì neo theo `T_new + 7` | UC14, BR |
| C31 | Chiếm đoạt tài khoản | Bắt buộc OTP khi đăng nhập thiết bị mới và khi xác nhận chuyển nhượng / đổi tài khoản nhận tiền | UC15 |

---

## Kiến trúc hệ thống (bám `l05` & Chương 4 báo cáo)

- **3 đặc tính chi phối (Architecture Characteristics):**
  1. *Scalability & Elasticity:* tải tăng ~100 lần trong cửa sổ mở bán concert.
  2. *Data Integrity & Consistency:* 0 bán trùng (oversell), 0 bỏ rơi ca đã trừ tiền chưa có vé.
  3. *Availability & Fault Tolerance:* chịu lỗi nút trong lúc mở bán và vận hành được tại cổng khi mất Internet.
  *(Đặc tính phụ: Fairness, Security, Auditability.)*

- **7 quyết định kiến trúc (ADR):**
  - **ADR-001 (Hybrid Style):** Service-based cho phần lõi nghiệp vụ; **Space-based** cho đường nóng chọn/giữ chỗ; **Event-driven (broker topology, `l05` tr.39)** cho hậu xử lý (email/SMS, hoàn tiền hàng loạt, đồng bộ thống kê).
  - **ADR-002 (Virtual Waiting Room):** Lớp app stateless + Redis Cluster replicated lưu hàng chờ, deduplication theo `userId`, grace period 5 phút và anti-replay `jti`; xả người có kiểm soát bằng admission token ký số.
  - **ADR-003 (In-Memory Seat Grid & Dual-Layer Anti-Oversell):** Chia kho chỗ theo khu (zone) về từng **Sales PU chủ** (có PU dự phòng) để triệt tiêu *data collision* của Space-based. Tách rõ 2 mức bền vững:
    - `SeatHold` tạm giữ nằm trên in-memory grid (tốc độ cao; mất hold trước khi trả tiền không gây sai lệch tài chính).
    - `Order Paid / Ticket Issued` ghi **đồng bộ** xuống PostgreSQL qua transaction có partial `UNIQUE(event_id, seat_id)` (cho ghế ngồi) và `CHECK(sold_count <= capacity)` (cho khu đứng) + Transactional Outbox. Lưu lượng bước này đã bị chặn cứng bởi số ghế hữu hạn.
    - Write-behind chỉ dùng cho telemetry, đếm lượt xem và snapshot không trọng yếu.
  - **ADR-004 (Event Broker + Transactional Outbox + Idempotency):** Mọi sự kiện hậu thanh toán/hủy show đi qua Outbox; consumer lưu `processed_event_id` để đảm bảo idempotent.
  - **ADR-005 (Payment Reliability):** CAS `Held → PaymentPending`, gia hạn giữ tối đa 10 phút (giới hạn 1 đơn đang thanh toán/tài khoản), webhook idempotent, job Reconciler đối soát định kỳ và hoàn tiền tự động khi callback về muộn mà hết chỗ.
  - **ADR-006 (Offline Gate Check-in — CAP AP):** Chữ ký Ed25519 xác thực offline, khóa chuyển nhượng/bán lại tại T−24h để đóng băng snapshot vé, đồng bộ conflict detection khi có mạng.
  - **ADR-007 (Storage, Capacity & Elastic Deployment):**
    - *Lưu trữ (giả định 5 triệu vé/năm, ~2.000 sự kiện/năm):* dữ liệu thô ~10 GB/năm; **tính cả PostgreSQL tuple headers, B-tree/unique indexes và ~30% bloat là ~25–35 GB/năm**. Dữ liệu nóng 1–2 năm (~50–70 GB) nằm trên PostgreSQL Primary + Replica; dữ liệu cũ (năm 3–10 theo Luật Kế toán 10 năm) phân vùng theo năm và lưu trữ lạnh (compressed Parquet/dump) trên Object Storage (~100–350 GB cho 10 năm). Ảnh banner + sơ đồ chỗ ~10 GB/năm trên Object Storage + CDN. **Không lưu 5 triệu file ảnh QR/PDF tĩnh** (sinh động từ signed payload). RAM cho phòng chờ 200k người + kho 50k ghế chỉ **< 2 GB**. Log truy cập thường lấy mẫu 1% (giữ 14 ngày); log lỗi 4xx/5xx và financial audit log giữ **100%**.
    - *Năng lực tải mục tiêu (Production):* **150.000 – 250.000 người chờ đồng thời** ở Waiting Room (có thể lên 500k+ nếu đẩy lên Edge/CDN); **2.000 – 5.000 người chọn ghế đồng thời** ở Sales PUs (20k–40k hold ops/s in-memory); **300 – 500 giao dịch thanh toán chốt đơn/giây** (nút thắt thực tế là rate limit cổng thanh toán, trong khi PostgreSQL 8 vCPU chịu được 1.500–3.000 write TPS).
    - *Cấu hình triển khai 2 chế độ (Pre-warm theo lịch mở bán):*
      - **Ngày thường (Baseline):** Cloudflare CDN/WAF + 1 LB + 2 Core pods (2 vCPU/4 GB) + 2 Sales PU (2 vCPU/4 GB) + 1–2 Waiting Room pods + Redis Primary/Replica (2–4 GB) + RabbitMQ (2 vCPU/4 GB) + PostgreSQL Primary (4 vCPU/16 GB NVMe) + 1 Read Replica + PgBouncer.
      - **Cửa sổ mở bán lớn (Flash-Sale, bật trước 1h – tắt sau 2h):** pre-warm lên **6–8 Waiting Room pods** + **Redis Cluster (3 shards × 4 GB)** + **4–6 Sales PU pods (4 vCPU/8 GB)** chia theo khu + **4 Payment/Reconciler workers** + PostgreSQL Primary **8 vCPU/32 GB NVMe**. Tại sân vận động: máy quét di động tải snapshot mã hóa (~5–10 MB/50k vé) trước giờ mở cổng.

- **Bảng ánh xạ Space-based (`l05` tr.40) sang VTix:**
  - Processing Unit = `Sales PU` (phân khu theo zone)
  - In-Memory Data Grid = `SeatInventory` & `SeatHold` (kèm bản sao dự phòng)
  - Data Writer = đồng bộ hóa `Order/Ticket` xuống PostgreSQL (cùng Outbox) và write-behind cho analytics
  - Data Reader = nạp sơ đồ chỗ & cấu hình khu trước giờ mở bán
  - Messaging Grid = Waiting Room router + Event Broker
  - Deployment Manager = lịch pre-warm & co giãn số PU trong cửa sổ mở bán

- **4+1 Views:** Use-Case view, Logical view (package + chỉ số coupling), Implementation view (component với provided/required interfaces), Process view (PU, data writer, reconciler, scanner sync), Deployment view (Cloud Baseline/Flash-Sale + Venue LAN).

---

## Demo mô phỏng có CSDL thật (điểm cộng; Node ≥ 22.13, không cài npm ở backend)

> **Định vị rõ trong báo cáo & bảo vệ:** Demo chạy trên laptop bằng `worker_threads` + SQLite WAL là **bản mô phỏng cơ chế (functional & concurrency prototype)** để kiểm chứng partitioning, failover, atomic lock, idempotency, reconciler và offline Ed25519 QR — không phải triển khai phân tán production (vì SQLite chỉ có 1 writer tại một thời điểm).

```
demo/
  server-public.js       node:http (Port 3000) – Public Customer API + Ticketbox-style UI (KHÔNG lộ API soát vé)
  server-internal.js     node:http (Port 3001) – Internal Staff Ops & Gate QR Scanner API (tách biệt hoàn toàn khỏi web user)
  src/                   mỗi file ánh xạ 1–1 tới component trên component diagram
    clock.js, trace.js   đồng hồ giả lập (tua nhanh TTL), nhật ký sự kiện cho console
    event-broker.js      pub/sub + Outbox; consumer lưu processedEventId (idempotent)
    waiting-room.js      hàng chờ xáo ngẫu nhiên, dedup theo userId, token ký HMAC, anti-replay jti
    sales-pu.js          2 PU chạy worker_threads; mỗi khu có PU chủ & PU dự phòng; giữ chỗ nguyên tử (7p) + khu đứng
    data-writer.js       ghi đồng bộ chốt đơn xuống SQLite (WAL) với partial UNIQUE index & CHECK capacity
    order-service.js     state machine Order + CAS Held → PaymentPending (gia hạn 10p, max 1 đơn pending/user)
    payment-fake.js      công tắc mô phỏng: chấp nhận / từ chối / trễ / gửi trùng / mất callback
    reconciler.js        quét đơn PaymentPending: xuất vé hoặc hoàn tiền tự động
    ticket-service.js    xuất, chuyển, bán lại; QR = payload ký Ed25519 (node:crypto), cutoff T-24h
    checkin-service.js   tải snapshot mã hóa, quét offline, đồng bộ & phát hiện quét trùng
    notification.js      email/SMS giả lập, có retry backoff
    repository.js        interface; SqliteRepository (node:sqlite) + InMemoryRepository (dự phòng)
    schema.sql, seed.js
  public/                Web khách hàng kiểu Ticketbox (index, waiting room, seat map, thanh toán QR thật, My Tickets)
  internal-web/          Web nội bộ nhân viên (gate-scanner camera QR offline/online, ops console, organizer P1)
  load_test.js           N người ảo tranh M ghế → in sold=M, oversell=0, paidWithoutTicket=0, p95, kích thước file DB
  test/*.test.js         node --test, ≥ 25 test truy vết tới edge-cases.md
```

**Phân tầng ưu tiên Demo (tránh vỡ tiến độ):**
- **P0 (MVP bắt buộc – 5 kịch bản lõi, ~5 phút trình diễn):**
  1. Mở bán + load test 2.000 người ảo tranh 100 ghế → `oversell = 0`, `paidWithoutTicket = 0` (C01, C08).
  2. Hai cửa sổ `buyer.html` bấm cùng 1 ghế trong cùng thời điểm (C08).
  3. Tắt 1 PU giữa lúc bán, PU dự phòng nhận tiếp (C12).
  4. Callback thanh toán về muộn sau khi hết hạn giữ + callback gửi trùng (C13, C14).
  5. Hai trang `gate.html` tắt mạng cùng quét 1 QR (Ed25519), bật mạng đồng bộ lại thì phát hiện trùng (C23, C24).
- **P1 (Mở rộng nếu còn thời gian, ~2 phút thêm):**
  6. Chuyển vé xong thì QR cũ bị từ chối (C20).
  7. Hủy show, Saga hoàn tiền hàng loạt + trang `organizer.html` (C27).

URL dạng `#scene=…&freeze=1` (hoặc ảnh chụp + video quay sẵn) làm phương án dự phòng khi trình chiếu.

---

## Cấu trúc báo cáo & quy ước (khớp `group-project-guideline.docx`)

- **Ngôn ngữ:** `docs/`, `diagrams/`, báo cáo (25–30 trang) và slide (~18 trang, có speaker notes) viết **tiếng Anh** (đồng bộ theo chương trình IT3120E). `PLAN.md` và `README.md` (điều phối nhóm) viết **tiếng Việt**.
- **Dàn ý báo cáo (bám sát mẫu thầy phát):**
  - **Chapter 1. Problem Statement:** Ngữ cảnh, sự cố AS-IS thực tế, mục tiêu và giải pháp tổng quan.
  - **Chapter 2. Business Modeling:** 2.1 Cơ cấu tổ chức (VTix & Organizer), 2.2 Quy trình nghiệp vụ (Business UC, AS-IS/TO-BE "Mở bán vé"), 2.3 Domain Model.
  - **Chapter 3. Requirements Analysis:** 3.1 Yêu cầu chức năng (biểu đồ gói phân rã, biểu đồ UC, đặc tả 15 UC — UC07 đầy đủ, còn lại gọn), 3.2 Yêu cầu phi chức năng (NFR) & tóm tắt các tình huống biên quan trọng.
  - **Chapter 4. System Analysis & Design:**
    - *4.1 Architecture:* so sánh phong cách, ADR-001..007, 4+1 views (Logical/Package metrics, Implementation/Component, Process, Deployment Baseline & Flash-Sale).
    - *4.2 Design Techniques (Design Patterns):* Repository/DAO, State Pattern (`Order`, `Ticket`), Strategy/Adapter (`PaymentGateway`), Transactional Outbox & Idempotency.
    - *4.3 Use Case Design:* **UC07 làm đủ 7 sản phẩm** (đặc tả, activity, ECB, sequence chính & thay thế, communication, VOPC, user story); **UC08** có sequence ca callback trễ; **UC13** có sequence ca quét offline & sync; các UC còn lại viết gọn (lớp + sequence chính); biểu đồ lớp hợp nhất và 4 state machines (`Order`, `Ticket`, `Event`, `QueueEntry`).
  - **Chapter 5. Implementation & Deployment:** Cấu trúc mã nguồn demo, ánh xạ component → file, môi trường triển khai (local simulation vs production sizing).
  - **Chapter 6. Testing & Evaluation:** Kịch bản thử nghiệm (≥25 test cases ánh xạ C01–C31), kết quả load test, ma trận truy vết (traceability matrix) và đánh giá ưu/nhược điểm.
  - **Chapter 7. Conclusion & Future Work.**
- **Quy ước mô hình UML:**
  - Tên lớp, actor, trạng thái lấy duy nhất từ `docs/glossary.md`.
  - Mỗi cặp actor–UC có 1 boundary; mỗi UC có 1 control; không có liên kết trực tiếp `boundary → entity`.
  - Domain model không ghi kiểu dữ liệu, phương thức hay khóa ngoại.
  - Mọi association có cơ số (multiplicity) và tên vai trò; không có phụ thuộc vòng giữa các gói.
  - Mã truy vết thống nhất: `UCxx`, `BR-xx`, `NFR-xx`, `US-xx`, `ADR-00x`, `Cxx`.
- **Cấu trúc thư mục dự án:**
  ```
  ./
    PLAN.md, README.md, build.sh
    docs/
      glossary.md, business-rules.md, nfr.md, use-cases.md, user-stories.md,
      edge-cases.md, traceability.md, review-checklist.md
      architecture/        style-comparison.md, adr-001…007.md, package-metrics.md, design-patterns.md
    diagrams/common/, A/ … E/
    report/                report.md, outline.md (kèm bộ câu hỏi bảo vệ thử), build_report.py, slides/
    demo/
  ```

---

## Công cụ build & môi trường thực tế (Linux)

- **Đã kiểm tra trên máy hiện tại:**
  - `node`: **v22.22.0** (hỗ trợ `node:sqlite` sẵn kèm `ExperimentalWarning`; có sẵn fallback `InMemoryRepository`).
  - `python3`: sẵn có (`/home/hungchan/miniconda3/bin/python3`).
  - `dot` (Graphviz): sẵn có (`/usr/bin/dot`).
  - Trình duyệt xuất PDF headless: `chromium` / `chromium-browser` (`/snap/bin/chromium`) — `build.sh` tự động dò `chromium`, `chromium-browser`, hoặc `google-chrome`.
- **Cần chuẩn bị ở Bước 1:**
  - Cài `plantuml` (hoặc tải `plantuml.jar` kèm Java; nếu không cài được Java thì chuyển sang công cụ CLI render không phụ thuộc Java / Mermaid).
  - Cài `pptxgenjs` cục bộ trong `report/slides/` bằng `npm install`.
  - Kiểm tra `pdfinfo` (`poppler-utils`) hoặc dùng Python đếm số trang PDF để kiểm soát giới hạn 25–30 trang.

---

## Thứ tự thực hiện và lịch nhóm (12/12 – 21/12)

1. **Bước 1 – Gói khởi động (12/12):** Hoàn thiện `PLAN.md`, `README.md`, `glossary.md`, `business-rules.md`, `nfr.md`, `use-cases.md` (danh mục + đặc tả đủ UC07), `edge-cases.md`, `outline.md`, `review-checklist.md`, cài `plantuml` và dựng `build.sh` + `build_report.py`. Nhóm chốt phạm vi.
2. **Bước 2 – Nghiệp vụ và yêu cầu (13–14/12, Review #1):** Cơ cấu tổ chức (2.1), Business UC, AS-IS/TO-BE "Mở bán vé", Domain Model, đặc tả 15 UC, User Stories.
3. **Bước 3 – Phân tích & thiết kế UC (15–17/12, Review #2):** **UC07 làm đủ 7 sản phẩm**; UC08 & UC13 thêm sequence tình huống lỗi/offline; các UC còn lại làm lớp + sequence gọn; biểu đồ lớp hợp nhất; 4 state machines (`Order`, `Ticket`, `Event`, `QueueEntry`); mục 4.2 Design Patterns.
4. **Bước 4 – Kiến trúc (17–18/12):** So sánh phong cách, ADR-001…007, Package (+ coupling metrics), Component, Process, Deployment (Baseline/Flash-sale + Venue LAN), bảng ánh xạ Space-based.
5. **Bước 5 – Demo mô phỏng (18–20/12):** Dựng trọn gói **P0 (MVP)** trước (server, waiting room, 2 PU `worker_threads`, SQLite WAL, payment-fake, reconciler, offline check-in, load test, ≥25 test); còn thời gian làm tiếp **P1** (transfer/resale/cancel show UI) và chụp ảnh/quay video dự phòng.
6. **Bước 6 – Báo cáo, slide & tập bảo vệ (20–21/12, Review #3):** Chạy `./build.sh`, kiểm tra 25–30 trang và độ nhất quán glossary; ngày 21/12 tập thuyết trình và hỏi chéo theo bộ câu hỏi thử.

> Nếu hạn nộp dời sớm hơn: hoàn thành Bước 1–4 + báo cáo là đủ tiêu chuẩn nộp; cắt P1 trước, giữ P0 load test + unit test.

---

## Rủi ro dự án & câu hỏi bảo vệ thử (đưa vào `report/outline.md`)

| Câu hỏi / Rủi ro | Cách đối phó |
|---|---|
| "Clone Ticketbox thì có gì mới?" | Bảng *sự cố thực tế → yêu cầu → ADR → bằng chứng test/load test*; thương hiệu, thiết kế, dữ liệu hoàn toàn tự xây dựng |
| "Dữ liệu lưu ở đâu, 10 năm phình ra bao nhiêu?" | ADR-007: ~25–35 GB/năm (gồm index & bloat), partition theo năm + cold archive S3 (~100–350 GB/10 năm), không lưu file QR/PDF tĩnh; load test in kích thước DB thực tế |
| "Chịu tải tối đa bao nhiêu người? Cấu hình deploy thế nào?" | Tách rõ 3 tầng: 150k–250k người chờ ở Waiting Room, 2k–5k chọn ghế đồng thời ở Sales PU, 300–500 checkout TPS (nút thắt là cổng thanh toán); 2 cấu hình Baseline vs Pre-warm Flash-Sale |
| "Space-based có quá tay không? Chạy SQLite trên laptop sao gọi là Space-based?" | Chỉ áp Space-based cho đường nóng giữ chỗ (kèm bảng chấm điểm so sánh); ghi rõ demo laptop là **mô phỏng cơ chế** (`worker_threads` + SQLite WAL), còn triển khai thật dùng PU cluster + PostgreSQL |
| "Write-behind chết PU thì sao? Khu đứng không có ghế thì sao chống bán trùng?" | `SeatHold` ở in-memory grid (mất hold chọn lại); chốt `Paid/Issued` ghi **đồng bộ** vào DB có `UNIQUE(event_id, seat_id)` (ghế ngồi) và `CHECK(sold_count <= capacity)` (khu đứng) |
| "Phòng chờ stateless sao chống mở 2 tab / dùng lại token?" | App tier stateless + trạng thái đặt ngoài ở Redis Cluster có replica (lưu vị trí theo `userId`, `last_seen` 5 phút, `used_jti`) |
| "Hai cổng mất mạng cùng quét một vé?" | ADR-006 phân tích đánh đổi CAP (AP), khóa chuyển nhượng & bán lại ở **T−24h** để đóng băng snapshot, chia cổng theo khu, cảnh báo an ninh khi sync |
| Demo hỏng hoặc máy trình chiếu thiếu `node:sqlite` | Biến môi trường chuyển sang `InMemoryRepository`; sẵn video quay trước và cảnh freeze |
| Thành viên trễ việc | Thứ tự cắt phạm vi: UC11 → UC03 → UC14 (còn 12 UC); Demo cắt P1 giữ P0 |
| Báo cáo vượt 30 trang | Chỉ UC07 đủ 7 sản phẩm, UC08/UC13 thêm sequence lỗi, còn lại gọn; kiểm tra số trang tự động sau mỗi lần build |
| Thầy hỏi chéo phần người khác làm | Tập hỏi đáp chéo cả 5 người ngày 21/12 theo bộ câu hỏi thử trong `report/outline.md` |

---

## Kiểm chứng hoàn thành (Verification)

- `./build.sh` render toàn bộ biểu đồ không lỗi; báo cáo PDF đạt **25–30 trang**; xuất được file `.pptx`.
- `node --test demo/test/` pass 100% (≥25 test).
- `node demo/load_test.js --users 2000 --seats 100` cho kết quả `sold=100 oversell=0 paidWithoutTicket=0` kèm p95 latency và kích thước file DB.
- Chạy thông suốt 5 kịch bản P0 trên `buyer.html`, `gate.html`, `console.html` (kể cả tắt mạng ở `gate.html` để kiểm chứng C23/C24).
- Kiểm tra nhất quán tự động: 100% tên lớp, actor, trạng thái trong `diagrams/` khớp `docs/glossary.md`; 100% dòng trong `docs/edge-cases.md` có truy vết UC/BR/ADR và test/demo.
