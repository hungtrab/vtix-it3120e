'use strict';

const { EventStatus, ZoneKind } = require('../domain/models');

// Real Argon2id hash of "123456" ($argon2id$v=19$m=65536,t=3,p=4$...) — precomputed for instant startup
// Generated via argon2.hash('123456', { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 })
const DEMO_PASSWORD_HASH_123456 =
  '$argon2id$v=19$m=65536,t=3,p=4$A4TRvJihgKXbYqSYDFvVZg$u54RtlpFdzRq8A95cgriB1ihtiDCwggIHVujzK2Z5CY';

function buildSeats(zoneCode, rows, cols) {
  const seats = [];
  for (let r = 0; r < rows; r++) {
    const row = String.fromCharCode(65 + r);
    for (let c = 1; c <= cols; c++) {
      seats.push({
        id: `${zoneCode}-${row}${c}`,
        row,
        number: c,
        status: 'FREE',
      });
    }
  }
  return seats;
}

function seedDemoData({ repo, grid, clock }) {
  const now = clock.now();
  const day = 24 * 3600 * 1000;

  // Seed 4 Customer accounts + 2 GateStaff accounts + 1 Organizer account (all password = "123456", Argon2id)
  const sampleUsers = [
    { email: 'alice@gmail.com', fullName: 'Nguyễn Minh Anh', phone: '0901000001', role: 'Customer' },
    { email: 'bob@gmail.com', fullName: 'Trần Quốc Bảo', phone: '0901000002', role: 'Customer' },
    { email: 'charlie@gmail.com', fullName: 'Lê Hoàng Nam', phone: '0901000003', role: 'Customer' },
    { email: 'demo@gmail.com', fullName: 'Phạm Minh Tuấn', phone: '0901000009', role: 'Customer' },
    { email: 'gate1@vtix.vn', fullName: 'Nhân viên Cổng A', phone: '0902000001', role: 'GateStaff' },
    { email: 'gate2@vtix.vn', fullName: 'Nhân viên Cổng B', phone: '0902000002', role: 'GateStaff' },
    { email: 'org@vtix.vn', fullName: 'Ban Tổ Chức VTix Live', phone: '0903000001', role: 'Organizer' },
  ];
  for (const u of sampleUsers) {
    repo.createUser({
      id: u.email,
      email: u.email,
      passwordHash: DEMO_PASSWORD_HASH_123456,
      fullName: u.fullName,
      phone: u.phone,
      role: u.role,
      nowMs: now,
    });
  }

  const events = [
    {
      id: 'EVT-REAL-QR',
      title: 'Đêm Nhạc Acoustic: Mùa Đông Hà Nội 2026',
      titleEn: 'Acoustic Night: Hanoi Winter 2026',
      subtitle: 'Hòa nhạc Acoustic cùng ban nhạc trẻ & khách mời đặc biệt tại không gian cổ điển',
      subtitleEn: 'An intimate acoustic concert featuring rising bands & special guests in a historic hall',
      category: 'Nhạc sống',
      description:
        'Một buổi tối ấm áp giữa lòng phố cổ với những bản tình ca acoustic được phối khí mộc mạc. Mở cổng đón khách từ 19:00, chương trình bắt đầu lúc 20:00. Vui lòng xuất trình mã QR vé điện tử tại cửa soát vé.',
      descriptionEn:
        'Spend a warm winter evening in the heart of Hanoi with stripped-back acoustic ballads performed live. Doors open at 19:00 and the show starts at 20:00. Please present your e-ticket QR code at the entrance.',
      venueName: 'Nhà hát Lớn Hà Nội · Số 1 Tràng Tiền, Hoàn Kiếm',
      venueNameEn: 'Hanoi Opera House · 1 Trang Tien, Hoan Kiem',
      bannerUrl: '/images/acoustic-hanoi.jpg',
      startTime: now + 7 * day,
      saleOpenTime: now - 60_000,
      layoutVersion: 1,
      maxTicketsPerUser: 4,
      status: EventStatus.ON_SALE,
      zones: [
        { id: 'Z-VIP-A', name: 'VIP Seating A', kind: ZoneKind.SEATED, price: 2000, capacity: 24, seats: buildSeats('VA', 4, 6) },
        { id: 'Z-STD-B', name: 'Standard B', kind: ZoneKind.SEATED, price: 5000, capacity: 24, seats: buildSeats('SB', 4, 6) },
        { id: 'Z-GA-C', name: 'Fanzone Standing C', kind: ZoneKind.STANDING, price: 2000, capacity: 60, seats: [] },
      ],
    },
    {
      id: 'EVT-STADIUM',
      title: 'SAO ĐÊM CONCERT — MỸ ĐÌNH STADIUM TOUR 2026',
      titleEn: 'SAO DEM CONCERT — MY DINH STADIUM TOUR 2026',
      subtitle: 'Đại nhạc hội âm thanh ánh sáng quy mô 40.000 khán giả',
      subtitleEn: 'A 40,000-capacity stadium spectacle with world-class sound and lighting',
      category: 'Nhạc sống',
      description:
        'Đêm nhạc sân vận động lớn nhất năm quy tụ hơn 20 nghệ sĩ hàng đầu với sân khấu 360 độ chuẩn quốc tế. Khán giả xếp hàng phòng chờ trực tuyến và nhận vé điện tử ngay sau khi thanh toán.',
      descriptionEn:
        'The biggest stadium concert of the year bringing together over 20 top artists on an international 360-degree stage. Join the virtual queue and receive your e-ticket immediately upon payment.',
      venueName: 'Sân vận động Quốc gia Mỹ Đình · Nam Từ Liêm, Hà Nội',
      venueNameEn: 'My Dinh National Stadium · Nam Tu Liem, Hanoi',
      bannerUrl: '/images/sao-dem-concert.jpg',
      startTime: now + 14 * day,
      saleOpenTime: now - 60_000,
      layoutVersion: 1,
      maxTicketsPerUser: 4,
      status: EventStatus.ON_SALE,
      zones: [
        { id: 'Z-SVIP-A', name: 'SVIP Front Row', kind: ZoneKind.SEATED, price: 2500000, capacity: 50, seats: buildSeats('SV', 5, 10) },
        { id: 'Z-CAT1-B', name: 'CAT 1 Seated', kind: ZoneKind.SEATED, price: 1200000, capacity: 50, seats: buildSeats('C1', 5, 10) },
        { id: 'Z-PIT-C', name: 'Standing Pit C', kind: ZoneKind.STANDING, price: 800000, capacity: 100, seats: [] },
        { id: 'Z-GA-D', name: 'General Standing D', kind: ZoneKind.STANDING, price: 500000, capacity: 100, seats: [] },
      ],
    },
    {
      id: 'EVT-THEATER',
      title: 'Nhạc Kịch Broadway: Đêm Trắng Giữa Lòng Hà Nội',
      titleEn: 'Broadway Musical: White Nights in Hanoi',
      subtitle: 'Dàn nhạc giao hưởng 60 nghệ sĩ — Công diễn duy nhất tháng 12',
      subtitleEn: '60-piece symphony orchestra — Exclusive December premiere',
      category: 'Sân khấu & Nghệ thuật',
      description:
        'Tác phẩm nhạc kịch đương đại kết hợp múa đương đại và dàn nhạc sống tại Nhà hát Hồ Gươm. Hỗ trợ chuyển nhượng vé điện tử an toàn trước giờ diễn 24 giờ.',
      descriptionEn:
        'A contemporary musical blending modern choreography and a live orchestra at Ho Guom Opera. Supports secure e-ticket transfers up to 24 hours before showtime.',
      venueName: 'Nhà hát Hồ Gươm · 40 Hàng Bài, Hoàn Kiếm, Hà Nội',
      venueNameEn: 'Ho Guom Opera · 40 Hang Bai, Hoan Kiem, Hanoi',
      bannerUrl: '/images/broadway-hanoi.jpg',
      startTime: now + 10 * day,
      saleOpenTime: now - 60_000,
      layoutVersion: 1,
      maxTicketsPerUser: 4,
      status: EventStatus.ON_SALE,
      zones: [
        { id: 'Z-ORCH-A', name: 'Orchestra VIP', kind: ZoneKind.SEATED, price: 1800000, capacity: 24, seats: buildSeats('OR', 4, 6) },
        { id: 'Z-BALC-B', name: 'Balcony Standard', kind: ZoneKind.SEATED, price: 950000, capacity: 24, seats: buildSeats('BL', 4, 6) },
      ],
    },
    {
      id: 'EVT-TECH',
      title: 'Vietnam Tech & Cloud Summit 2026',
      titleEn: 'Vietnam Tech & Cloud Summit 2026',
      subtitle: 'Hội nghị công nghệ thường niên dành cho kỹ sư phần mềm & kiến trúc sư hệ thống',
      subtitleEn: 'Annual engineering conference for software engineers & systems architects',
      category: 'Hội thảo & Workshop',
      description:
        'Quy tụ hơn 30 diễn giả từ các tập đoàn công nghệ chia sẻ kinh nghiệm thực chiến về điện toán đám mây, dữ liệu lớn, bảo mật ứng dụng và thiết kế hệ thống quy mô lớn.',
      descriptionEn:
        'Over 30 engineering leaders from top tech companies share practical insights on cloud infrastructure, big data, application security, and large-scale system design.',
      venueName: 'Trung tâm Hội nghị Quốc gia · Đại lộ Thăng Long, Hà Nội',
      venueNameEn: 'National Convention Center · Thang Long Blvd, Hanoi',
      bannerUrl: '/images/tech-summit.jpg',
      startTime: now + 21 * day,
      saleOpenTime: now - 60_000,
      layoutVersion: 1,
      maxTicketsPerUser: 4,
      status: EventStatus.ON_SALE,
      zones: [
        { id: 'Z-PASS-A', name: 'All-Access Summit Pass', kind: ZoneKind.STANDING, price: 450000, capacity: 120, seats: [] },
        { id: 'Z-STU-B', name: 'Student Pass', kind: ZoneKind.STANDING, price: 150000, capacity: 80, seats: [] },
      ],
    },
  ];

  for (const ev of events) {
    repo.saveEvent(ev);
    grid.loadEvent(ev);
  }

  repo.savePromo({ code: 'VTIX50', eventId: 'EVT-STADIUM', discountValue: 50000, maxUses: 10 });
  repo.savePromo({ code: 'LAST1', eventId: 'EVT-STADIUM', discountValue: 100000, maxUses: 1 });
  repo.savePromo({ code: 'TEST1K', eventId: 'EVT-REAL-QR', discountValue: 1000, maxUses: 5 });

  return events;
}

module.exports = { seedDemoData, buildSeats };
