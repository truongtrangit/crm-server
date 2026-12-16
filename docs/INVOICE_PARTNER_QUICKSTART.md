# Tài Liệu Tích Hợp Nhanh (Quickstart) — API Xuất Hoá Đơn Điện Tử Tự Động

> **Dành cho:** Đội ngũ Lập trình viên Đối tác tích hợp (Key.vn & các đối tác bên thứ 3)  
> **File Postman đi kèm:** `docs/Invoice_External_API.postman_collection.json` (Import trực tiếp vào Postman để chạy thử ngay)

---

## 1. Thông Tin Kết Nối Cơ Bản

| Môi trường | Base URL |
| --- | --- |
| **Production** | `https://final.vn/api/external/v1/invoices` |
| **Dev / Staging** | `https://crm-server-rvzz.onrender.com/api/external/v1/invoices` |

### Headers gửi kèm trong mọi Request

```http
Content-Type: application/json
X-API-Key: <api_key_rieng_do_crm_cap>        # Bắt buộc (hệ thống tự nhận diện đối tác từ key)
X-Idempotency-Key: <ma_duy_nhat_moi_request> # Khuyến nghị khi gọi POST (chống tạo trùng khi retry mạng)
```

> **Lưu ý bảo mật:** Máy chủ gọi API của bạn cần được đăng ký **IP tĩnh (IP Whitelist)** với đội vận hành CRM. Nếu gọi từ IP chưa đăng ký, API sẽ trả về lỗi `403`.

---

## 2. Tóm Tắt 4 API Cần Dùng

| STT | Method & Endpoint | Khi nào sử dụng? |
| --- | --- | --- |
| 1 | `GET /products` | Lấy danh sách mã Sản phẩm (`code` / `id`) đã được cấu hình sẵn trên CRM |
| 2 | `GET /template` | Xem nhanh cấu trúc JSON mẫu và bảng mã Thuế suất / Loại hàng hoá |
| 3 | `POST /` | **Tạo & phát hành hoá đơn** (Gửi 1 Object để xuất 1 hoá đơn, hoặc gửi 1 Array để xuất nhiều hoá đơn cùng lúc) |
| 4 | `GET /:id` | Tra cứu lại trạng thái, Số hoá đơn, Mã tra cứu BKAV (MTC) theo mã đơn hàng `sourceId` của bạn |

---

## 3. Thông Tin Người Mua (`buyer`) & Các Trường Chung Của Hoá Đơn

Khi gọi `POST /api/external/v1/invoices`, bạn cần truyền object `buyer` theo đúng **4 nhóm đối tượng** chuẩn Nghị định 123/2020/NĐ-CP & 70/2025/NĐ-CP:

1. **Khách lẻ (`personal`)**:
   - *Thiếu thông tin* (chỉ có tên / địa chỉ / SĐT, không có CCCD): CRM tự xuất sang BKAV với tên **`"Bán cho người tiêu dùng"`** và để trống CCCD, MST, Tên đơn vị, Địa chỉ.
   - *Đủ thông tin*: khi truyền `cccd` (12 số), **bắt buộc** truyền đủ `name` (Họ và tên) + `address` (Địa chỉ).
2. **Cá nhân kinh doanh (`business_individual`)**: **Bắt buộc** `name` (Họ và tên) + `cccd` (12 số) + `address` + `email`.
3. **Hộ kinh doanh (`household_business`)**: **Bắt buộc** `unitName` (Tên hộ kinh doanh) + `cccd` của chủ hộ (12 số) + `address` + `email`.
4. **Công ty (`company`)**: **Bắt buộc** `taxCode` (MST 10 số hoặc 13 số chi nhánh) + `unitName` (Tên công ty) + `address` + `email`.

### 3.1. Bảng Chi Tiết & Quy Đổi Sang BKAV

| Nhóm đối tượng (`buyer.type`) | Trường bắt buộc trên API | `BuyerName` (BKAV) | `BuyerTaxCode` (BKAV) | `CCCD` (BKAV) | `BuyerUnitName` (BKAV) | `BuyerAddress` (BKAV) |
| --- | --- | --- | --- | --- | --- | --- |
| `personal` *(thiếu thông tin)* | Không bắt buộc | `"Bán cho người tiêu dùng"` | `""` | `""` | `""` | `""` |
| `personal` *(đủ thông tin)* | `cccd` (12 số), `name`, `address` | `name` | `""` | `cccd` | `""` | `address` |
| `business_individual` | `name`, `cccd` (12 số), `address`, `email` | `name` | `cccd` | `""` | `""` | `address` |
| `household_business` | `unitName`, `cccd` (12 số), `address`, `email` | `""` | `cccd` (chủ hộ) | `""` | `unitName` | `address` |
| `company` | `taxCode` (10/13 số), `unitName`, `address`, `email` | `""` | `taxCode` | `""` | `unitName` | `address` |

> **Các trường bổ sung trong `buyer`**: `phone` (SĐT), `code` (Mã KH `BuyerCode`), `bankAccount` (Số TK ngân hàng).

### 3.2. Mẫu `buyer` Chuẩn Cho 4 Đối Tượng

- **Trường hợp 1 — Công ty (`"type": "company"`):**
```json
"buyer": {
  "type": "company",
  "taxCode": "0101234567",
  "unitName": "CÔNG TY TNHH GIẢI PHÁP SỐ ABC",
  "address": "123 Cầu Giấy, Hà Nội",
  "email": "ketoan@abc.vn",
  "phone": "0901234567"
}
```

- **Trường hợp 2 — Hộ kinh doanh (`"type": "household_business"`):**
```json
"buyer": {
  "type": "household_business",
  "unitName": "HỘ KINH DOANH NGUYỄN VĂN A",
  "cccd": "079095123456",
  "address": "45 Lê Lợi, Quận 1, TP.HCM",
  "email": "hkd@gmail.com",
  "phone": "0988888888"
}
```

- **Trường hợp 3 — Cá nhân kinh doanh (`"type": "business_individual"`):**
```json
"buyer": {
  "type": "business_individual",
  "name": "Lê Văn C",
  "cccd": "079095123456",
  "address": "45 Lê Lợi, Quận 1, TP.HCM",
  "email": "levanc@gmail.com",
  "phone": "0988888888"
}
```

- **Trường hợp 4a — Khách lẻ có đầy đủ thông tin (`"type": "personal"`):**
```json
"buyer": {
  "type": "personal",
  "name": "Trần Thị B",
  "cccd": "079095123456",
  "address": "45 Lê Lợi, Quận 1, TP.HCM",
  "email": "tranthib@gmail.com"
}
```

- **Trường hợp 4b — Khách lẻ không cung cấp đủ thông tin:** *(Hoặc bỏ hẳn `buyer`, BKAV tự nhận `"Bán cho người tiêu dùng"`)*
```json
"buyer": {
  "type": "personal",
  "name": "Trần Thị B"
}
```

### 3.3. Các Trường Cấp Hoá Đơn (Top-Level Fields) Thường Dùng

| Trường | Kiểu | Bắt buộc | Mặc định | Ghi chú |
| --- | --- | --- | --- | --- |
| `sourceId` | `string` | **Khuyến nghị** | `null` | Mã đơn hàng duy nhất bên hệ thống đối tác (dùng chống xuất trùng & tra cứu qua `GET /:id`). |
| `billCode` | `string` | Không | `= sourceId` | Mã chứng từ/đơn hàng in trên hoá đơn. |
| `paymentMethod` | `string` | Không | `"TM/CK"` | Hình thức thanh toán: `"TM"` (Tiền mặt), `"CK"` (Chuyển khoản), `"TM/CK"` (Tiền mặt / Chuyển khoản). |
| `isDraft` | `boolean` | Không | `false` | `false` = đẩy sang BKAV ngay; `true` = chỉ lưu nháp trên CRM (dùng khi test UAT). |
| `invoiceDate` | `string (ISO)` | Không | Hiện tại | Ngày lập hoá đơn (VD: `"2026-11-20T04:00:00.000Z"`). |
| `note` | `string` | Không | `""` | Ghi chú chung cho hoá đơn. |
| `buyer` | `object` | Khuyến nghị | `{ type: "personal" }` | Thông tin người mua (xem mục 3.1). |
| `items` | `array` | **Bắt buộc (≥ 1)** | — | Danh sách dòng hàng hoá / dịch vụ (xem mục 4). |

---

## 4. Hai Cách Gửi Hàng Hoá Khi Tạo Hoá Đơn (`items[]`)

Khi gọi `POST /api/external/v1/invoices`, hệ thống hỗ trợ **2 cách truyền danh sách hàng hoá (`items[]`)** cực kỳ rõ ràng:

### Cách 1 — Dùng Sản phẩm đã cấu hình sẵn trên CRM *(Khuyên dùng cho Key.vn)*
- Bạn **chỉ cần gửi `itemCode` (mã SKU) hoặc `productId`** kèm số lượng `quantity`.
- Hệ thống CRM sẽ **tự động lấy 100% thông tin sản phẩm có sẵn** (Tên hàng hoá, Đơn vị tính, Đơn giá, Thuế suất VAT) để xuất hoá đơn.
- Nếu mã sản phẩm không tồn tại hoặc đang tạm ngưng trên CRM, API sẽ báo lỗi `400` ngay.

```json
"items": [
  {
    "itemCode": "ZB5000",
    "quantity": 2
  }
]
```

### Cách 2 — Tự truyền đầy đủ thông tin hàng hoá *(Khi không dùng mã Sản phẩm có sẵn)*
- Nếu bạn **không truyền** `itemCode` / `productId`, bạn **bắt buộc truyền đầy đủ các trường hợp lệ** theo loại dòng hàng hoá (`itemType`):
  - **Hàng hoá / dịch vụ thường (`"itemType": "goods"`):** Bắt buộc đủ 5 trường: `itemName` (tên hàng), `unitName` (đơn vị tính), `quantity` (`> 0`), `unitPrice` (`>= 0`), `taxRate` (thuế suất: `10`, `8`, `5`, `0`, `-1` [Không chịu thuế], `-2` [Không kê khai]).
  - **Hàng khuyến mãi (`"itemType": "promotion"`):** Bắt buộc `itemName`, `unitName`, `quantity` (`> 0`). Hệ thống tự tính đơn giá & tiền thuế = `0`.
  - **Chiết khấu thương mại (`"itemType": "discount"`):** Bắt buộc `itemName` và `amount` (`> 0`, số tiền cần giảm trừ trước thuế).
  - **Dòng ghi chú (`"itemType": "note"`):** Chỉ cần `itemName` (nội dung ghi chú hiển thị trên hoá đơn).

> **Tự truyền tiền thuế (`taxAmount`) cho từng dòng *(Tuỳ chọn — yêu cầu cấp quyền riêng)*:**
> - Mặc định CRM tự tính `taxAmount = round(taxableBase × taxRate / 100)` (`taxAmountSource: "system"`).
> - Nếu đối tác của bạn được CRM cấp quyền `allowCustomTax = true`, bạn có thể truyền thêm trường **`taxAmount`** (`>= 0`) trên từng phần tử trong `items[]` (áp dụng cho cả Cách 1 dùng SKU lẫn Cách 2 tự truyền). CRM sẽ nhận và gửi thẳng giá trị này sang BKAV (`taxAmountSource: "external"`).
> - Nếu đối tác **chưa được cấp quyền** mà vẫn truyền `taxAmount` → API trả `403 Forbidden` (`EXTERNAL_CUSTOM_TAX_NOT_ALLOWED`).
> - Nếu `taxAmount` chênh lệch vượt ngưỡng cho phép so với `amount × taxRate%` (mặc định tối đa `1%` hoặc tối thiểu `10 VND` cho dòng giá trị nhỏ) → API trả `400 Bad Request` (`EXTERNAL_TAX_VARIANCE_EXCEEDED`).

```json
"items": [
  {
    "itemType": "goods",
    "itemName": "Gói phần mềm quản lý 12 tháng",
    "unitName": "Gói",
    "quantity": 1,
    "unitPrice": 2000000,
    "taxRate": 8
  },
  {
    "itemType": "promotion",
    "itemName": "Tặng thêm 1 tháng sử dụng",
    "unitName": "Tháng",
    "quantity": 1
  },
  {
    "itemType": "discount",
    "itemName": "Chiết khấu thanh toán sớm",
    "amount": 200000
  },
  {
    "itemType": "note",
    "itemName": "Thanh toán theo đơn hàng #ORD-001"
  }
]
```

---

## 5. Ví Dụ Copy-Paste Chạy Ngay

### 5.1. Xuất 1 Hoá đơn theo Mã Sản phẩm (SKU)

```bash
curl -X POST "https://final.vn/api/external/v1/invoices" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <YOUR_API_KEY>" \
  -H "X-Idempotency-Key: ord-20261120-001" \
  -d '{
    "sourceId": "ORD-20261120-001",
    "paymentMethod": "CK",
    "buyer": {
      "type": "company",
      "name": "Nguyễn Văn A",
      "unitName": "CÔNG TY TNHH GIẢI PHÁP SỐ ABC",
      "taxCode": "0101234567",
      "address": "123 Cầu Giấy, Hà Nội",
      "email": "ketoan@abc.vn",
      "phone": "0901234567"
    },
    "items": [
      {
        "itemCode": "ZB5000",
        "quantity": 2
      }
    ]
  }'
```

**Kết quả trả về (`201 Created`):**
```json
{
  "statusCode": 201,
  "message": "Tạo hoá đơn thành công",
  "data": {
    "id": "INV-20261120-0001",
    "status": "pending_sign",
    "invoiceForm": "1",
    "invoiceSerial": "C26MVK",
    "invoiceNo": 15,
    "lookupCode": "UBOXN28UY9",
    "lookupUrl": "https://final.vn/tra-cuu-hoa-don/UBOXN28UY9",
    "maCuaCQT": "",
    "billCode": "ORD-20261120-001",
    "sourceModule": "zcode",
    "sourceId": "ORD-20261120-001",
    "totalAmountBeforeTax": 1000000,
    "totalDiscountAmount": 0,
    "totalTaxAmount": 100000,
    "totalAmount": 1100000,
    "currency": "VND",
    "duplicate": false
  }
}
```

> **Link gửi trực tiếp cho Khách hàng cuối (`data.lookupUrl`):**  
> Khi hoá đơn được BKAV cấp Mã tra cứu (`lookupCode`), response sẽ trả về luôn trường **`data.lookupUrl`** (ví dụ: `https://final.vn/tra-cuu-hoa-don/UBOXN28UY9`). Bạn có thể gửi trực tiếp đường link này qua Email/Zalo/SMS hoặc gắn vào trang Đơn hàng cho khách hàng bấm vào xem & tải PDF/XML ngay trên giao diện sạch sẽ của CRM (không cần đăng nhập, không dính banner quảng cáo của BKAV).

> **Mẹo khi đang test tích hợp (UAT):** Bạn có thể truyền thêm `"isDraft": true` trong JSON body để CRM kiểm tra dữ liệu và tạo **hoá đơn nháp (`status: "draft"`)** mà chưa đẩy sang BKAV (không làm tốn số hoá đơn thật). Khi lên Production, bỏ `"isDraft"` (hoặc để `"isDraft": false`) để phát hành thẳng sang BKAV.

---

### 5.2. Gửi 1 Mảng để Xuất Nhiều Hoá đơn Riêng Biệt (Tối đa 30 hoá đơn / lần)

Nếu cần xuất nhiều đơn hàng cùng lúc, gửi trực tiếp **một mảng JSON `[ {...}, {...} ]`**. **Mỗi phần tử trong mảng sẽ xuất ra 1 hoá đơn riêng biệt** (đơn nào lỗi chỉ báo lỗi đơn đó, các đơn còn lại vẫn xuất bình thường):

```bash
curl -X POST "https://final.vn/api/external/v1/invoices" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <YOUR_API_KEY>" \
  -H "X-Idempotency-Key: batch-20261120-01" \
  -d '[
    {
      "sourceId": "ORD-101",
      "buyer": { "type": "personal", "name": "Khách lẻ 101", "email": "kh101@gmail.com" },
      "items": [{ "itemCode": "ZB5000", "quantity": 1 }]
    },
    {
      "sourceId": "ORD-102",
      "buyer": {
        "type": "company",
        "name": "Trần Văn B",
        "unitName": "CÔNG TY XYZ",
        "taxCode": "0309999999",
        "address": "Quận 1, TP.HCM",
        "email": "ketoan@xyz.vn"
      },
      "items": [
        {
          "itemType": "goods",
          "itemName": "Dịch vụ triển khai",
          "unitName": "Gói",
          "quantity": 1,
          "unitPrice": 1500000,
          "taxRate": 10
        }
      ]
    }
  ]'
```

---

### 5.3. Tra cứu lại Hoá đơn theo Mã đơn hàng (`sourceId`)

```bash
curl -X GET "https://final.vn/api/external/v1/invoices/ORD-20261120-001" \
  -H "X-API-Key: <YOUR_API_KEY>"
```

---

## 6. Giải Thích Nhanh Trạng Thái Hoá Đơn (`data.status`) & Mã Lỗi

### Trạng thái Hoá đơn (`data.status`)
- `"issued"`: Đã phát hành & ký số thành công trên BKAV.
- `"pending_sign"`: Đã tạo và được BKAV cấp số hoá đơn (`invoiceNo`) + mã tra cứu (`lookupCode`), đang chờ kế toán ký số.
- `"draft"`: Đang lưu nháp trên CRM (khi bạn truyền `"isDraft": true`).
- `"error"`: BKAV từ chối phát hành (xem nguyên nhân chi tiết trong trường `data.providerErrorMessage`).

### Các Mã Lỗi HTTP Thường Gặp
- **`400 Bad Request`**:
  - Gửi `itemCode`/`productId` (Cách 1) nhưng mã sản phẩm chưa tồn tại hoặc đang bị tắt trên CRM → kiểm tra danh sách qua `GET /products`.
  - Gửi hàng hoá tự định nghĩa (Cách 2) nhưng thiếu trường bắt buộc (`itemName`, `unitName`, `quantity`, `unitPrice`, `taxRate`) → đọc `message` trả về để biết chính xác trường nào đang thiếu.
  - Gửi mảng vượt quá 30 hoá đơn / request → chia nhỏ mỗi lần gửi tối đa 30 phần tử.
- **`401 Unauthorized`**: Thiếu header `X-API-Key` hoặc sai key.
- **`403 Forbidden`**: IP máy chủ của bạn chưa được đưa vào danh sách IP Whitelist của đối tác trên CRM.
- **`404 Not Found`**: Không tìm thấy hoá đơn với mã tra cứu đã truyền (hoặc hoá đơn không thuộc đối tác của bạn).
- **`409 Conflict`**: Bạn đang gửi 2 request trùng `X-Idempotency-Key` cùng một lúc khi request đầu tiên vẫn đang chờ BKAV xử lý — hãy đợi vài giây rồi gọi lại.
- **`429 Too Many Requests`**: Vượt quá giới hạn 60 request / phút / IP (khuyến nghị gom nhiều đơn vào mảng Batch Array để tối ưu số lần gọi).
