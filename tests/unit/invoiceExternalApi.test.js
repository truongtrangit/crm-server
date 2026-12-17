let mockIdSeq = 0;
jest.mock('../../src/core/utils/id', () => ({
  generateMonotonicId: jest.fn(async (prefix) => {
    mockIdSeq += 1;
    return `${prefix}-20261120-${String(mockIdSeq).padStart(4, '0')}`;
  }),
  ID_PREFIXES: {
    INVOICE: 'INV',
    INVOICE_PROVIDER: 'IPR',
    INVOICE_PRODUCT: 'IVP',
  },
}));

const axios = require('axios');
const AdapterFactory = require('../../src/modules/invoice/adapters/AdapterFactory');
const InvoiceService = require('../../src/modules/invoice/invoice.service');
const Invoice = require('../../src/modules/invoice/invoice.model');
const InvoiceProvider = require('../../src/modules/invoice/invoiceProvider.model');
const InvoiceProduct = require('../../src/modules/invoice/invoiceProduct.model');
const ZCodeIdempotencyKey = require('../../src/modules/zcode/zcodeIdempotencyKey.model');
const {
  externalCreateInvoiceSchema,
  externalInvoiceItemSchema,
} = require('../../src/modules/invoice/invoice.validation');
const {
  normalizeIp,
  matchesIpOrCidr,
  getConfiguredPartners,
  isIpAllowedForPartner,
  createExternalInvoicePartnerAuth,
  authenticateExternalInvoicePartner,
  verifyExternalInvoiceIdempotency,
} = require('../../src/core/middleware/externalInvoiceAuth');
const env = require('../../src/core/config/env');
const {
  INVOICE_STATUSES,
  INVOICE_SOURCE_MODULES,
  BKAV_TAX_RATE_IDS,
  BKAV_MAX_INVOICES_PER_REQUEST,
} = require('../../src/core/constants/invoice');

describe('Invoice External API (Multi-Partner: Key.vn & Dynamic 3rd-Party Partners)', () => {
  // ═══════════════════════════════════════════════════════════════════════════
  // 1. Multi-Partner Config & Auth Middleware
  // ═══════════════════════════════════════════════════════════════════════════
  describe('externalInvoiceAuth multi-partner middleware', () => {
    const mockPartnersEnv = {
      invoiceExternalPartners: env.buildInvoiceExternalPartners({
        INVOICE_EXTERNAL_PARTNERS: JSON.stringify({
          keyvn: {
            apiKey: 'keyvn_secret_key',
            allowedIps: '1.1.1.1, 10.0.0.1',
          },
          partnerb: {
            apiKey: 'partnerb_secret_key',
            allowedIps: '2.2.2.2',
          },
          partnerc: {
            apiKey: 'partnerc_secret_key',
            allowedIps: ['3.3.3.3', '3.3.3.4'],
          },
        }),
      }),
    };

    test('buildInvoiceExternalPartners nạp & cô lập cấu hình apiKey, allowedIps cho nhiều đối tác từ JSON INVOICE_EXTERNAL_PARTNERS với 1 id duy nhất', () => {
      const partners = getConfiguredPartners(mockPartnersEnv);
      expect(partners).toHaveLength(3);

      const keyvn = partners.find((p) => p.id === 'keyvn');
      const partnerB = partners.find((p) => p.id === 'partnerb');
      const partnerC = partners.find((p) => p.id === 'partnerc');

      expect(keyvn).toMatchObject({
        id: 'keyvn',
        apiKey: 'keyvn_secret_key',
        allowedIps: '1.1.1.1, 10.0.0.1',
      });
      expect(partnerB).toMatchObject({
        id: 'partnerb',
        apiKey: 'partnerb_secret_key',
        allowedIps: '2.2.2.2',
      });
      expect(partnerC).toMatchObject({
        id: 'partnerc',
        apiKey: 'partnerc_secret_key',
        allowedIps: '3.3.3.3,3.3.3.4',
      });
    });

    test('authenticateExternalInvoicePartner nhận diện đúng từng đối tác theo X-API-Key và gắn req.externalPartner', () => {
      const authMiddleware = createExternalInvoicePartnerAuth(mockPartnersEnv);

      // 1. Key.vn gọi từ IP 1.1.1.1
      const reqKeyvn = {
        header: jest.fn((h) => (h === 'X-API-Key' ? 'keyvn_secret_key' : null)),
        headers: {},
        ip: '1.1.1.1',
      };
      const resKeyvn = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const nextKeyvn = jest.fn();

      authMiddleware(reqKeyvn, resKeyvn, nextKeyvn);
      expect(nextKeyvn).toHaveBeenCalledTimes(1);
      expect(reqKeyvn.externalPartner.id).toBe('keyvn');

      // 2. PartnerB gọi từ IP 2.2.2.2
      const reqPartnerB = {
        header: jest.fn((h) =>
          h === 'X-API-Key' ? 'partnerb_secret_key' : null,
        ),
        headers: {},
        ip: '2.2.2.2',
      };
      const resPartnerB = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };
      const nextPartnerB = jest.fn();

      authMiddleware(reqPartnerB, resPartnerB, nextPartnerB);
      expect(nextPartnerB).toHaveBeenCalledTimes(1);
      expect(reqPartnerB.externalPartner.id).toBe('partnerb');
    });

    test('Cô lập IP allowlist theo từng đối tác: IP của keyvn (1.1.1.1) gọi bằng key của partnerb sẽ bị chặn 403 PARTNERB_IP_FORBIDDEN', () => {
      const authMiddleware = createExternalInvoicePartnerAuth(mockPartnersEnv);
      const req = {
        header: jest.fn((h) =>
          h === 'X-API-Key' ? 'partnerb_secret_key' : null,
        ),
        headers: {},
        ip: '1.1.1.1', // IP của keyvn, không nằm trong INVOICE_PARTNER_PARTNERB_ALLOWED_IPS (2.2.2.2)
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();

      authMiddleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'PARTNERB_IP_FORBIDDEN',
        }),
      );
    });

    test('authenticateExternalInvoicePartner chấp nhận key hợp lệ của keyvn và từ chối key sai với 401', () => {
      const authMiddleware = createExternalInvoicePartnerAuth(mockPartnersEnv);
      const reqOk = {
        header: jest.fn((h) => (h === 'X-API-Key' ? 'keyvn_secret_key' : null)),
        headers: {},
        ip: '1.1.1.1',
      };
      const resOk = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const nextOk = jest.fn();
      authMiddleware(reqOk, resOk, nextOk);
      expect(nextOk).toHaveBeenCalledTimes(1);
      expect(reqOk.externalPartner.id).toBe(INVOICE_SOURCE_MODULES.KEYVN);

      const reqBad = {
        header: jest.fn(() => 'wrong-key'),
        headers: {},
        ip: '127.0.0.1',
      };
      const resBad = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const nextBad = jest.fn();
      authMiddleware(reqBad, resBad, nextBad);
      expect(nextBad).not.toHaveBeenCalled();
      expect(resBad.status).toHaveBeenCalledWith(401);
      expect(reqBad.externalSecurityContext.apiKeyValid).toBe(false);
    });

    test('isIpAllowedForPartner hỗ trợ ::ffff: IPv4-mapped IPv6, dải mạng CIDR và 0.0.0.0', () => {
      expect(normalizeIp('::ffff:103.112.10.20')).toBe('103.112.10.20');
      expect(matchesIpOrCidr('::ffff:103.112.10.20', '103.112.10.20')).toBe(
        true,
      );
      expect(matchesIpOrCidr('103.112.10.25', '103.112.10.0/24')).toBe(true);
      expect(matchesIpOrCidr('103.112.11.25', '103.112.10.0/24')).toBe(false);

      expect(isIpAllowedForPartner('10.0.0.1', { allowedIps: '' })).toBe(true);
      expect(
        isIpAllowedForPartner('10.0.0.1', { allowedIps: '0.0.0.0, 1.2.3.4' }),
      ).toBe(true);
      expect(
        isIpAllowedForPartner('::ffff:1.2.3.4', { allowedIps: '1.2.3.4' }),
      ).toBe(true);
      expect(
        isIpAllowedForPartner('::ffff:10.0.5.99', {
          allowedIps: '10.0.5.0/24',
        }),
      ).toBe(true);
      expect(
        isIpAllowedForPartner('10.0.0.1', {
          allowedIps: '1.2.3.4, 10.0.5.0/24',
        }),
      ).toBe(false);
    });

    test('verifyExternalInvoiceIdempotency trả 409 INVOICE_EXTERNAL_IN_PROGRESS khi 2 request trùng key đến đồng thời', async () => {
      const dupErr = Object.assign(new Error('duplicate key'), { code: 11000 });
      jest.spyOn(ZCodeIdempotencyKey, 'create').mockRejectedValueOnce(dupErr);
      jest.spyOn(ZCodeIdempotencyKey, 'findOne').mockReturnValueOnce({
        lean: jest.fn().mockResolvedValue({
          key: 'inv_ext:keyvn:same-key',
          status: 'processing',
        }),
      });

      const req = {
        header: jest.fn((h) => (h === 'X-Idempotency-Key' ? 'same-key' : null)),
        headers: {},
        externalPartner: { id: 'keyvn' },
        ip: '127.0.0.1',
      };
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();

      await verifyExternalInvoiceIdempotency(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'INVOICE_EXTERNAL_IN_PROGRESS' }),
      );
      jest.restoreAllMocks();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. Validation Schema
  // ═══════════════════════════════════════════════════════════════════════════
  describe('externalCreateInvoiceSchema & externalInvoiceItemSchema', () => {
    test('chấp nhận dòng hàng hoá chỉ truyền productId/id hoặc itemCode/productCode + quantity', () => {
      expect(
        externalInvoiceItemSchema.validate({ itemCode: 'ZB5000', quantity: 2 })
          .error,
      ).toBeUndefined();
      expect(
        externalInvoiceItemSchema.validate({
          productId: 'IVP-20261120-0001',
          quantity: 1,
        }).error,
      ).toBeUndefined();
      expect(
        externalInvoiceItemSchema.validate({
          id: 'IVP-20261120-0001',
          quantity: 3,
        }).error,
      ).toBeUndefined();
    });

    test('chấp nhận dòng hàng hoá inline khi truyền ĐẦY ĐỦ toàn bộ field bắt buộc theo từng loại dòng', () => {
      // goods: phải đủ itemName, unitName, quantity, unitPrice, taxRate
      expect(
        externalInvoiceItemSchema.validate({
          itemType: 'goods',
          itemName: 'Dòng goods',
          unitName: 'Gói',
          quantity: 1,
          unitPrice: 100000,
          taxRate: 10,
        }).error,
      ).toBeUndefined();

      // promotion: phải đủ itemName, unitName, quantity
      expect(
        externalInvoiceItemSchema.validate({
          itemType: 'promotion',
          itemName: 'Dòng KM',
          unitName: 'Tháng',
          quantity: 1,
        }).error,
      ).toBeUndefined();

      // discount: phải đủ itemName + amount > 0
      expect(
        externalInvoiceItemSchema.validate({
          itemType: 'discount',
          itemName: 'Chiết khấu',
          amount: 50000,
        }).error,
      ).toBeUndefined();

      // note: chỉ cần itemName
      expect(
        externalInvoiceItemSchema.validate({
          itemType: 'note',
          itemName: 'Ghi chú đơn hàng',
        }).error,
      ).toBeUndefined();

      // vehicle: đủ 5 trường goods + userDefineDetails
      expect(
        externalInvoiceItemSchema.validate({
          itemType: 'vehicle',
          itemName: 'Xe máy Honda',
          unitName: 'Chiếc',
          quantity: 1,
          unitPrice: 40000000,
          taxRate: 10,
          userDefineDetails: { SKhung: 'ABC', SMay: 'XYZ' },
        }).error,
      ).toBeUndefined();
    });

    test('từ chối dòng hàng hoá tự định nghĩa (không có productId/itemCode) nếu thiếu bất kỳ field bắt buộc nào (unitName, quantity, unitPrice, taxRate)', () => {
      const { error } = externalInvoiceItemSchema.validate({
        itemName: 'Gói dịch vụ thiếu field',
        quantity: 1,
      });
      expect(error).toBeDefined();
      expect(error.message).toContain('unitName');
      expect(error.message).toContain('unitPrice');
      expect(error.message).toContain('taxRate');
    });

    test('externalCreateInvoiceSchema mặc định isDraft = false, paymentMethod = TM/CK', () => {
      const { error, value } = externalCreateInvoiceSchema.validate({
        sourceId: 'KEYVN-1',
        items: [{ itemCode: 'ZB5000', quantity: 1 }],
      });
      expect(error).toBeUndefined();
      expect(value.isDraft).toBe(false);
      expect(value.paymentMethod).toBe('TM/CK');
      expect(value.providerId).toBeNull();
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. Service: Single, Custom Template, Batch Array & Deduplication
  // ═══════════════════════════════════════════════════════════════════════════
  describe('InvoiceService.createExternalInvoices', () => {
    const mockProvider = {
      id: 'IPR-DEFAULT-01',
      name: 'BKAV Demo',
      providerType: 'bkav',
      invoiceForm: '1',
      invoiceSerial: 'C26MVK',
      isActive: true,
      isDefault: true,
      bkav: { autoSign: false, cmdType: 112 },
    };

    const mockSkuProduct = {
      id: 'IVP-20261120-0001',
      code: 'ZB5000',
      name: 'Gói ZCode ZB5000',
      unitName: 'Gói',
      unitPrice: 500000,
      taxRate: 10,
      taxRateId: 3,
      itemTypeId: 0,
      isActive: true,
    };

    beforeEach(() => {
      jest.clearAllMocks();
      jest.spyOn(InvoiceProvider, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockProvider),
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('Single mode (SKU): tự động điền thông tin từ InvoiceProduct và phát hành qua provider mặc định', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(InvoiceProduct, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockSkuProduct),
      });
      jest.spyOn(Invoice, 'create').mockImplementation(async (doc) => ({
        ...doc,
        toObject: () => doc,
      }));
      const issueSpy = jest
        .spyOn(InvoiceService, '_issueViaProvider')
        .mockImplementation(async (inv) => ({
          ...inv,
          status: INVOICE_STATUSES.PENDING_SIGN,
          invoiceNo: 15,
          lookupCode: 'MTC15',
        }));

      const res = await InvoiceService.createExternalInvoices(
        {
          sourceId: 'KEYVN-ORD-001',
          buyer: {
            type: 'company',
            unitName: 'Cty ABC',
            taxCode: '0101234567',
            address: '123 Cầu Giấy, Hà Nội',
            email: 'ketoan@abc.vn',
          },
          items: [{ itemCode: 'zb5000', quantity: 2 }],
        },
        { partner: { id: INVOICE_SOURCE_MODULES.ZCODE } },
      );

      expect(res.isBatch).toBe(false);
      expect(res.duplicate).toBe(false);
      expect(issueSpy).toHaveBeenCalledTimes(1);
      expect(res.invoice.sourceModule).toBe('zcode');
      expect(res.invoice.sourceId).toBe('KEYVN-ORD-001');
      expect(res.invoice.billCode).toBe('KEYVN-ORD-001');
      expect(res.invoice.totalAmountBeforeTax).toBe(1000000);
      expect(res.invoice.totalTaxAmount).toBe(100000);
      expect(res.invoice.totalAmount).toBe(1100000);
      expect(res.invoice.items[0].itemName).toBe('Gói ZCode ZB5000');
      expect(res.invoice.items[0].unitName).toBe('Gói');
    });

    test('Single mode (SKU không tồn tại / bị tắt): báo lỗi 400 rõ ràng', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(InvoiceProduct, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });

      await expect(
        InvoiceService.createExternalInvoices(
          {
            sourceId: 'KEYVN-BAD-SKU',
            items: [{ itemCode: 'UNKNOWN_SKU', quantity: 1 }],
          },
          { partner: { id: 'zcode' } },
        ),
      ).rejects.toThrow(
        'Không tìm thấy sản phẩm đang hoạt động với mã SKU "UNKNOWN_SKU"',
      );
    });

    test('Khách lẻ thiếu thông tin (có tên nhưng không đủ CCCD + Địa chỉ) → CRM lưu "Bán cho người tiêu dùng", giữ email/phone', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(Invoice, 'create').mockImplementation(async (doc) => ({
        ...doc,
        toObject: () => doc,
      }));

      const res = await InvoiceService.createExternalInvoices(
        {
          isDraft: true,
          sourceId: 'RETAIL-MIN-001',
          buyer: {
            type: 'personal',
            name: 'Trần Thị B',
            address: '45 Lê Lợi',
            email: 'tranthib@gmail.com',
            phone: '0988888888',
          },
          items: [
            {
              itemType: 'goods',
              itemName: 'Gói phần mềm',
              unitName: 'Gói',
              quantity: 1,
              unitPrice: 1000000,
              taxRate: 8,
            },
          ],
        },
        { partner: { id: 'keyvn' } },
      );

      expect(res.invoice.buyer).toMatchObject({
        type: 'personal',
        name: 'Bán cho người tiêu dùng',
        cccd: '',
        taxCode: '',
        unitName: '',
        address: '',
        email: 'tranthib@gmail.com',
        phone: '0988888888',
      });
    });

    test('Custom inline template: hỗ trợ goods + promotion + discount + note + tự suy taxRateId 8% → 9', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(Invoice, 'create').mockImplementation(async (doc) => ({
        ...doc,
        toObject: () => doc,
      }));

      const res = await InvoiceService.createExternalInvoices(
        {
          isDraft: true,
          sourceId: 'CUSTOM-001',
          items: [
            {
              itemType: 'goods',
              itemName: 'Dịch vụ tuỳ chỉnh',
              unitName: 'Gói',
              quantity: 1,
              unitPrice: 1000000,
              taxRate: 8,
            },
            {
              itemType: 'promotion',
              itemName: 'Tặng kèm 1 tháng',
              unitName: 'Tháng',
              quantity: 1,
              unitPrice: 999999, // bị ép về 0 vì là khuyến mãi
            },
            {
              itemType: 'discount',
              itemName: 'Chiết khấu VIP',
              amount: 100000,
            },
            {
              itemType: 'note',
              itemName: 'Đơn hàng từ đối tác X',
            },
          ],
        },
        { partner: { id: 'partner_x' } },
      );

      expect(res.isBatch).toBe(false);
      expect(res.invoice.status).toBe(INVOICE_STATUSES.DRAFT);
      expect(res.invoice.buyer.name).toBe('Bán cho người tiêu dùng');
      expect(res.invoice.items).toHaveLength(4);
      // Hàng thường 8% → taxRateId = 9, tax = 80000
      expect(res.invoice.items[0].taxRateId).toBe(BKAV_TAX_RATE_IDS.TAX_8);
      expect(res.invoice.items[0].taxAmount).toBe(80000);
      // Khuyến mãi → itemTypeId = 15, amount = 0
      expect(res.invoice.items[1].itemTypeId).toBe(15);
      expect(res.invoice.items[1].amount).toBe(0);
      // Chiết khấu → isDiscount = true, amount = 100000
      expect(res.invoice.items[2].isDiscount).toBe(true);
      expect(res.invoice.items[2].taxAmount).toBe(0);
      // Ghi chú → itemTypeId = 4, quantity = 0
      expect(res.invoice.items[3].itemTypeId).toBe(4);
      expect(res.invoice.items[3].quantity).toBe(0);
      // Tổng: 1,000,000 - 100,000 CK = 900,000 trước thuế + 80,000 VAT = 980,000
      expect(res.invoice.totalAmountBeforeTax).toBe(900000);
      expect(res.invoice.totalDiscountAmount).toBe(100000);
      expect(res.invoice.totalTaxAmount).toBe(80000);
      expect(res.invoice.totalAmount).toBe(980000);
    });

    test('Batch array: prefetch Product 1 lần, tái sử dụng Provider 1 lần, mỗi phần tử xuất 1 hoá đơn riêng, phần tử lỗi không làm hỏng các phần tử khác', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      const productFindSpy = jest
        .spyOn(InvoiceProduct, 'find')
        .mockReturnValue({
          lean: jest.fn().mockResolvedValue([mockSkuProduct]),
        });
      let seq = 0;
      jest.spyOn(Invoice, 'create').mockImplementation(async (doc) => {
        seq += 1;
        const created = { ...doc, id: `INV-BATCH-${seq}` };
        return { ...created, toObject: () => created };
      });
      jest
        .spyOn(InvoiceService, '_issueViaProvider')
        .mockImplementation(async (inv) => ({
          ...inv,
          status: INVOICE_STATUSES.ISSUED,
          invoiceNo: 100 + seq,
        }));

      const batchPayload = [
        {
          sourceId: 'ORD-1',
          buyer: { type: 'personal', name: 'KH 1' },
          items: [{ itemCode: 'ZB5000', quantity: 1 }],
        },
        {
          sourceId: 'ORD-2-INVALID',
          buyer: { type: 'personal', name: 'KH 2' },
          items: [{ itemCode: 'NON_EXISTENT', quantity: 1 }],
        },
        {
          sourceId: 'ORD-3',
          buyer: { type: 'personal', name: 'KH 3' },
          items: [
            {
              itemName: 'Hàng tự do',
              unitName: 'Lần',
              quantity: 2,
              unitPrice: 100000,
              taxRate: 0,
            },
          ],
        },
      ];

      const res = await InvoiceService.createExternalInvoices(batchPayload, {
        partner: { id: 'zcode' },
      });

      // Chống N+1: chỉ 1 query prefetch product và 1 query provider cho cả batch
      expect(productFindSpy).toHaveBeenCalledTimes(1);
      expect(InvoiceProvider.findOne).toHaveBeenCalledTimes(1);

      expect(res.isBatch).toBe(true);
      expect(res.total).toBe(3);
      expect(res.successCount).toBe(2);
      expect(res.failCount).toBe(1);
      expect(res.results[0].success).toBe(true);
      expect(res.results[0].invoice.id).toMatch(/^INV-BATCH-/);
      expect(res.results[1].success).toBe(false);
      expect(res.results[1].error).toContain('NON_EXISTENT');
      expect(res.results[2].success).toBe(true);
      expect(res.results[2].invoice.totalAmount).toBe(200000);
    });

    test('Bảo mật: chống giả mạo sourceModule từ client body và lọc sourceModule khi tra cứu GET /:id (chống IDOR)', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(Invoice, 'create').mockImplementation(async (doc) => ({
        ...doc,
        toObject: () => doc,
      }));

      // Partner B cố tình gửi sourceModule: 'zcode' trong body → phải bị ép về 'partnerb'
      const created = await InvoiceService.createExternalInvoices(
        {
          isDraft: true,
          sourceModule: 'zcode',
          sourceId: 'SPOOF-001',
          items: [
            {
              itemType: 'goods',
              itemName: 'Dịch vụ B',
              unitName: 'Gói',
              quantity: 1,
              unitPrice: 100000,
              taxRate: 10,
            },
          ],
        },
        { partner: { id: 'partnerb' } },
      );
      expect(created.invoice.sourceModule).toBe('partnerb');

      // Tra cứu getExternalInvoiceByRef bắt buộc truyền filter sourceModule = partnerId
      const findOneSpy = jest.spyOn(Invoice, 'findOne').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(null),
        }),
      });
      await expect(
        InvoiceService.getExternalInvoiceByRef('KEYVN-ORD-001', 'partnerb'),
      ).rejects.toThrow('Không tìm thấy hoá đơn');
      expect(findOneSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceModule: 'partnerb',
        }),
      );
    });

    test('Chống Race Condition: 2 request đến đồng thời với cùng (sourceModule, sourceId) chỉ tạo 1 hoá đơn, request thứ 2 trả duplicate=true', async () => {
      let createdRecord = null;
      jest.spyOn(Invoice, 'findOne').mockImplementation(() => ({
        lean: jest.fn().mockImplementation(async () => createdRecord),
      }));
      const createSpy = jest
        .spyOn(Invoice, 'create')
        .mockImplementation(async (doc) => {
          await new Promise((r) => setTimeout(r, 30));
          createdRecord = { ...doc };
          return { ...doc, toObject: () => doc };
        });

      const payload = {
        isDraft: true,
        sourceId: 'CONCURRENT-ORD-01',
        items: [
          {
            itemType: 'goods',
            itemName: 'Dịch vụ',
            unitName: 'Gói',
            quantity: 1,
            unitPrice: 100000,
            taxRate: 10,
          },
        ],
      };

      const [r1, r2] = await Promise.all([
        InvoiceService.createExternalInvoices(payload, { partner: { id: 'zcode' } }),
        InvoiceService.createExternalInvoices(payload, { partner: { id: 'zcode' } }),
      ]);

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect([r1.duplicate, r2.duplicate].sort()).toEqual([false, true]);
      expect(r1.invoice.id).toBe(r2.invoice.id);
    });

    test('syncFromProvider giữ nguyên taxRate = 0% (không bị biến thành 10%)', async () => {
      const mockInvDoc = {
        id: 'INV-TAX0',
        providerId: mockProvider.id,
        providerInvoiceGUID: 'guid-tax0',
        items: [],
        save: jest.fn().mockResolvedValue(true),
        toObject() {
          return this;
        },
      };
      jest.spyOn(Invoice, 'findOne').mockResolvedValue(mockInvDoc);
      const AdapterFactory = require('../../src/modules/invoice/adapters/AdapterFactory');
      jest.spyOn(AdapterFactory, 'create').mockReturnValue({
        getInfo: jest.fn().mockResolvedValue({
          success: true,
          crmStatus: INVOICE_STATUSES.ISSUED,
          data: {
            Invoice: { InvoiceNo: 10, InvoiceStatusID: 2 },
            ListInvoiceDetailsWS: [
              {
                ItemName: 'Dịch vụ VAT 0%',
                UnitName: 'Gói',
                Qty: 1,
                Price: 500000,
                Amount: 500000,
                TaxRateID: 1,
                TaxRate: 0,
                TaxAmount: 0,
              },
            ],
          },
        }),
      });

      await InvoiceService.syncFromProvider('INV-TAX0');
      expect(mockInvDoc.items[0].taxRate).toBe(0);
      expect(mockInvDoc.items[0].taxAmount).toBe(0);
    });

    test('Per-item deduplication: trả về hoá đơn cũ với duplicate=true khi trùng sourceId', async () => {
      const existingInv = {
        id: 'INV-EXISTING-01',
        status: INVOICE_STATUSES.ISSUED,
        sourceModule: 'zcode',
        sourceId: 'KEYVN-DUP-01',
        billCode: 'KEYVN-DUP-01',
        invoiceNo: 55,
        lookupCode: 'MTC55',
        totalAmount: 550000,
        items: [],
      };
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(existingInv),
      });
      const createSpy = jest.spyOn(Invoice, 'create');

      const res = await InvoiceService.createExternalInvoices(
        {
          sourceId: 'KEYVN-DUP-01',
          items: [{ itemCode: 'ZB5000', quantity: 1 }],
        },
        { partner: { id: 'zcode' } },
      );

      expect(res.duplicate).toBe(true);
      expect(res.invoice.id).toBe('INV-EXISTING-01');
      expect(createSpy).not.toHaveBeenCalled();
    });

    test('từ chối mảng rỗng hoặc vượt quá 30 hoá đơn mỗi request', async () => {
      await expect(
        InvoiceService.createExternalInvoices([], { partner: { id: 'zcode' } }),
      ).rejects.toThrow('không được để trống');

      const tooMany = Array.from(
        { length: BKAV_MAX_INVOICES_PER_REQUEST + 1 },
        (_, i) => ({
          sourceId: `ORD-${i}`,
          items: [{ itemName: 'A', quantity: 1, unitPrice: 1000 }],
        }),
      );
      await expect(
        InvoiceService.createExternalInvoices(tooMany, { partner: { id: 'zcode' } }),
      ).rejects.toThrow(`tối đa ${BKAV_MAX_INVOICES_PER_REQUEST}`);
    });

    test('getExternalInvoiceTemplate trả về đầy đủ enums và examples cho dev bên thứ 3', async () => {
      jest.spyOn(InvoiceProduct, 'find').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue([mockSkuProduct]),
        }),
      });

      const tpl = await InvoiceService.getExternalInvoiceTemplate();
      expect(tpl.maxInvoicesPerRequest).toBe(BKAV_MAX_INVOICES_PER_REQUEST);
      expect(tpl.enums.itemType).toHaveLength(5);
      expect(tpl.enums.taxRates).toHaveLength(7);
      expect(tpl.activeProductsCount).toBe(1);
      expect(tpl.examples.singleBySku.items[0].itemCode).toBe('ZB5000');
      expect(Array.isArray(tpl.examples.batchArray)).toBe(true);
    });

    test('Public Customer Lookup (getPublicInvoiceByCode): trả lookupUrl sạch cho khách hàng theo MTC và chặn dò quét bằng mã tuần tự INV-...', async () => {
      // 1. Chặn dò quét bằng mã tuần tự nội bộ INV-YYYYMMDD-XXXX hoặc mã ngắn < 6 ký tự
      await expect(
        InvoiceService.getPublicInvoiceByCode('INV-20261120-0001'),
      ).rejects.toThrow('Mã tra cứu hoá đơn không hợp lệ');
      await expect(
        InvoiceService.getPublicInvoiceByCode('123'),
      ).rejects.toThrow('Mã tra cứu hoá đơn không hợp lệ');

      // 2. Tra cứu hợp lệ theo lookupCode (MTC)
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            id: 'INV-20261120-0014',
            status: INVOICE_STATUSES.ISSUED,
            providerType: 'bkav',
            invoiceForm: '1',
            invoiceSerial: 'C26MVK',
            invoiceNo: 14,
            lookupCode: 'UBOXN28UY5',
            maCuaCQT: 'M1-26-ANIHZ-00000000014',
            buyer: {
              type: 'company',
              name: 'Nguyễn Văn A',
              unitName: 'CÔNG TY ABC',
              taxCode: '0101234567',
              address: 'Hà Nội',
            },
            items: [
              {
                itemCode: 'ZB5000',
                itemName: 'Gói ZCode ZB5000',
                unitName: 'Gói',
                quantity: 1,
                unitPrice: 500000,
                amount: 500000,
                taxRate: 10,
                taxAmount: 50000,
              },
            ],
            totalAmountBeforeTax: 500000,
            totalTaxAmount: 50000,
            totalAmount: 550000,
            currency: 'VND',
            providerCallLogs: [{ action: 'issue', success: true }],
            sourceModule: 'zcode',
            createdBy: 'external:zcode',
          }),
        }),
      });

      const pub = await InvoiceService.getPublicInvoiceByCode('uboxn28uy5');
      expect(pub.lookupCode).toBe('UBOXN28UY5');
      expect(pub.lookupUrl).toBe(
        `${env.invoicePublicUrl || env.publicAppUrl}/tra-cuu-hoa-don/UBOXN28UY5`,
      );
      expect(pub.invoiceNo).toBe(14);
      // Không rò rỉ dữ liệu nội bộ CRM ra API public
      expect(pub.providerCallLogs).toBeUndefined();
      expect(pub.sourceModule).toBeUndefined();
      expect(pub.createdBy).toBeUndefined();
    });

    test('resolveInvoicePublicBaseUrl tách biệt khỏi CLIENT_URL (CORS): ưu tiên INVOICE_PUBLIC_URL -> PUBLIC_APP_URL, không lấy IP/CORS wildcard', () => {
      // 1. Ưu tiên INVOICE_PUBLIC_URL và tự động loại bỏ trailing slash
      expect(
        env.resolveInvoicePublicBaseUrl({
          NODE_ENV: 'production',
          CLIENT_URL: 'http://188.166.241.110,http://final.vn',
          PUBLIC_APP_URL: 'https://final.vn/',
          INVOICE_PUBLIC_URL: 'https://hoadon.final.vn///',
        }),
      ).toBe('https://hoadon.final.vn');

      // 2. Fallback sang PUBLIC_APP_URL khi không có INVOICE_PUBLIC_URL (bỏ qua CLIENT_URL)
      expect(
        env.resolveInvoicePublicBaseUrl({
          NODE_ENV: 'production',
          CLIENT_URL: 'http://188.166.241.110,http://final.vn',
          PUBLIC_APP_URL: 'https://final.vn/',
        }),
      ).toBe('https://final.vn');

      // 3. Trên production, nếu không cấu hình PUBLIC_APP_URL / INVOICE_PUBLIC_URL -> trả rỗng (không leak origin từ CLIENT_URL)
      expect(
        env.resolveInvoicePublicBaseUrl({
          NODE_ENV: 'production',
          CLIENT_URL: 'http://188.166.241.110,https://final.vn',
        }),
      ).toBe('');

      // 4. Từ chối giá trị không hợp lệ như '*' hoặc thiếu http(s)://
      expect(
        env.resolveInvoicePublicBaseUrl({
          NODE_ENV: 'production',
          PUBLIC_APP_URL: '*',
          INVOICE_PUBLIC_URL: 'final.vn',
        }),
      ).toBe('');

      // 5. Môi trường dev/test không cấu hình -> mặc định http://localhost:3001 (port CRM Client)
      expect(
        env.resolveInvoicePublicBaseUrl({
          NODE_ENV: 'development',
          CLIENT_URL: '*',
        }),
      ).toBe('http://localhost:3001');
    });

    test('lookupTaxInfo: tra cứu theo CCCD 12 số đọc được tên cá nhân/chủ hộ từ BKAV (ChuDoanhNghiep/TenNNT) và fallback qua CRM history khi BKAV trả tên rỗng', async () => {
      // 1. Validate độ dài < 10 ký tự
      await expect(InvoiceService.lookupTaxInfo('12345')).rejects.toThrow(
        'Mã số thuế / CCCD không hợp lệ',
      );

      // 2. BKAV trả thông tin cá nhân/hộ KD theo CCCD 12 số (TenChinhThuc rỗng nhưng ChuDoanhNghiep có tên)
      jest.spyOn(InvoiceProvider, 'findOne').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(mockProvider),
        }),
      });
      jest.spyOn(AdapterFactory, 'create').mockReturnValue({
        lookupTaxCode: jest.fn().mockResolvedValue({
          success: true,
          data: {
            MaSoThue: '079095123456',
            TenChinhThuc: '',
            ChuDoanhNghiep: 'NGUYỄN VĂN CÁ NHÂN',
            DiaChiGiaoDichChinh: '123 Lê Lợi, Quận 1, TP.HCM',
            TrangThaiHoatDong: 'NNT đang hoạt động',
          },
        }),
      });

      const res1 = await InvoiceService.lookupTaxInfo('079095123456');
      expect(res1).toMatchObject({
        taxCode: '079095123456',
        cccd: '079095123456',
        name: 'NGUYỄN VĂN CÁ NHÂN',
        owner: 'NGUYỄN VĂN CÁ NHÂN',
        address: '123 Lê Lợi, Quận 1, TP.HCM',
        source: 'bkav',
      });

      // 3. Khi BKAV trả về object rỗng { TenChinhThuc: '' } -> KHÔNG được short-circuit trả { name: '' }, phải rơi xuống fallback (CRM history theo buyer.cccd)
      jest
        .spyOn(axios, 'get')
        .mockRejectedValue(new Error('Network offline in unit test'));
      jest.spyOn(AdapterFactory, 'create').mockReturnValue({
        lookupTaxCode: jest.fn().mockResolvedValue({
          success: true,
          data: { MaSoThue: '001099888777', TenChinhThuc: '' },
        }),
      });
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        sort: jest.fn().mockReturnValue({
          select: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue({
              buyer: {
                type: 'personal',
                name: 'Trần Thị Khách Hàng',
                cccd: '001099888777',
                address: 'Hà Nội',
                email: 'khach@example.com',
                phone: '0909123456',
              },
            }),
          }),
        }),
      });

      const res2 = await InvoiceService.lookupTaxInfo('001099888777');
      expect(res2).toMatchObject({
        cccd: '001099888777',
        name: 'Trần Thị Khách Hàng',
        address: 'Hà Nội',
        email: 'khach@example.com',
        phone: '0909123456',
        source: 'crm_history',
      });
    });

    test('External Custom Tax: chặn 403 nếu đối tác không có quyền allowCustomTax', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(InvoiceProvider, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockProvider),
      });

      await expect(
        InvoiceService.createExternalInvoices(
          {
            sourceId: 'TAX-DENIED-001',
            isDraft: true,
            buyer: { type: 'personal', name: 'Khách A' },
            items: [
              {
                itemType: 'goods',
                itemName: 'Dịch vụ A',
                unitName: 'Gói',
                quantity: 1,
                unitPrice: 1000000,
                taxRate: 10,
                taxAmount: 100000,
              },
            ],
          },
          {
            partner: { id: 'keyvn', allowCustomTax: false },
          },
        ),
      ).rejects.toMatchObject({
        status: 403,
        code: 'EXTERNAL_CUSTOM_TAX_NOT_ALLOWED',
      });
    });

    test('External Custom Tax: đối tác có allowCustomTax=true được truyền taxAmount trong ngưỡng sai số (1% hoặc min 10 VND) và lưu rõ taxAmountSource="external" + systemCalculatedTaxAmount', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(InvoiceProvider, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockProvider),
      });
      jest.spyOn(Invoice, 'create').mockImplementation(async (doc) => ({
        ...doc,
        toObject: () => doc,
      }));

      // 1. Dòng giá trị lớn: 1,000,000 × 10% = 100,000; partner gửi 100,500 (lệch 0.5% <= 1%) -> hợp lệ
      // 2. Dòng giá trị nhỏ: 100 × 8% = 8; partner gửi 15 (lệch 7 VND <= min 10 VND) -> hợp lệ
      const res = await InvoiceService.createExternalInvoices(
        {
          sourceId: 'TAX-OK-001',
          isDraft: true,
          buyer: { type: 'personal', name: 'Khách Custom Tax' },
          items: [
            {
              itemType: 'goods',
              itemName: 'Dịch vụ lớn',
              unitName: 'Gói',
              quantity: 1,
              unitPrice: 1000000,
              taxRate: 10,
              taxAmount: 100500,
            },
            {
              itemType: 'goods',
              itemName: 'Dịch vụ nhỏ',
              unitName: 'Gói',
              quantity: 1,
              unitPrice: 100,
              taxRate: 8,
              taxAmount: 15,
            },
          ],
        },
        {
          partner: {
            id: 'partnerb',
            allowCustomTax: true,
            taxTolerancePercent: 1,
            taxToleranceMinVnd: 10,
          },
        },
      );

      expect(res.invoice.taxCalculationMode).toBe('external');
      expect(res.invoice.totalTaxAmount).toBe(100515);
      expect(res.invoice.totalSystemTaxAmount).toBe(100008);
      expect(res.invoice.totalAmount).toBe(1100615);
      expect(res.invoice.items[0]).toMatchObject({
        taxAmount: 100500,
        taxAmountSource: 'external',
        systemCalculatedTaxAmount: 100000,
      });
      expect(res.invoice.items[1]).toMatchObject({
        taxAmount: 15,
        taxAmountSource: 'external',
        systemCalculatedTaxAmount: 8,
      });
    });

    test('External Custom Tax: từ chối 400 EXTERNAL_TAX_VARIANCE_EXCEEDED khi tiền thuế lệch vượt ngưỡng % hoặc dòng 0% nhưng gửi thuế > 0', async () => {
      jest.spyOn(Invoice, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(null),
      });
      jest.spyOn(InvoiceProvider, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockProvider),
      });

      const allowedPartner = {
        id: 'partnerb',
        allowCustomTax: true,
        taxTolerancePercent: 1,
        taxToleranceMinVnd: 10,
      };

      // Case A: 1,000,000 × 10% = 100,000 nhưng gửi 105,000 (lệch 5% > 1%) -> 400
      await expect(
        InvoiceService.createExternalInvoices(
          {
            sourceId: 'TAX-VARIANCE-001',
            isDraft: true,
            buyer: { type: 'personal', name: 'Khách Lệch Thuế' },
            items: [
              {
                itemType: 'goods',
                itemName: 'Gói Pro',
                unitName: 'Gói',
                quantity: 1,
                unitPrice: 1000000,
                taxRate: 10,
                taxAmount: 105000,
              },
            ],
          },
          { partner: allowedPartner },
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: 'EXTERNAL_TAX_VARIANCE_EXCEEDED',
      });

      // Case B: Dòng thuế suất 0% nhưng gửi taxAmount = 50 -> 400
      await expect(
        InvoiceService.createExternalInvoices(
          {
            sourceId: 'TAX-ZERO-001',
            isDraft: true,
            buyer: { type: 'personal', name: 'Khách 0%' },
            items: [
              {
                itemType: 'goods',
                itemName: 'Dịch vụ 0%',
                unitName: 'Gói',
                quantity: 1,
                unitPrice: 500000,
                taxRate: 0,
                taxAmount: 50,
              },
            ],
          },
          { partner: allowedPartner },
        ),
      ).rejects.toMatchObject({
        status: 400,
        code: 'EXTERNAL_TAX_VARIANCE_EXCEEDED',
      });
    });

    test('buildInvoiceExternalPartners hỗ trợ song song cả 2 mode (JSON INVOICE_EXTERNAL_PARTNERS & từng biến rời INVOICE_PARTNER_<ID>_*) và giữ đúng thứ tự override', () => {
      const parsed = env.buildInvoiceExternalPartners({
        NODE_ENV: 'test',
        INVOICE_EXTERNAL_TAX_TOLERANCE_PERCENT: '2',
        INVOICE_EXTERNAL_TAX_TOLERANCE_MIN_VND: '150',
        // Mode 2 (từng biến rời)
        INVOICE_PARTNER_KEYVN_API_KEY: 'kv_env_key',
        INVOICE_PARTNER_KEYVN_ALLOW_CUSTOM_TAX: 'true',
        INVOICE_PARTNER_PARTNERX_API_KEY: 'px_env_key',
        INVOICE_PARTNER_PARTNERX_ALLOW_CUSTOM_TAX: 'true',
        INVOICE_PARTNER_PARTNERX_TAX_TOLERANCE_PERCENT: '0.5',
        // Mode 1 (JSON) — thêm đối tác mới & override 1 field của partnerx
        INVOICE_EXTERNAL_PARTNERS: JSON.stringify({
          partnerx: {
            taxToleranceMinVnd: 200,
          },
          partnery: {
            apiKey: 'py_json_key',
            allowedIps: ['10.0.0.1'],
          },
        }),
      });

      expect(parsed.keyvn).toMatchObject({
        id: 'keyvn',
        apiKey: 'kv_env_key',
        allowCustomTax: true,
        taxTolerancePercent: 2,
        taxToleranceMinVnd: 150,
      });
      expect(parsed.partnerx).toMatchObject({
        id: 'partnerx',
        apiKey: 'px_env_key',
        allowCustomTax: true,
        taxTolerancePercent: 0.5,
        taxToleranceMinVnd: 200,
      });
      expect(parsed.partnery).toMatchObject({
        id: 'partnery',
        apiKey: 'py_json_key',
        allowedIps: '10.0.0.1',
        allowCustomTax: false,
        taxTolerancePercent: 2,
        taxToleranceMinVnd: 150,
      });
    });

    test('syncFromProvider giữ nguyên taxAmountSource="external", systemCalculatedTaxAmount và taxCalculationMode="external" khi đồng bộ từ BKAV', async () => {
      const mockInvoiceDoc = {
        id: 'INV-EXT-SYNC-01',
        providerId: 'IPR-01',
        taxCalculationMode: 'external',
        totalSystemTaxAmount: 160000,
        items: [
          {
            itemCode: 'SP01',
            itemName: 'Gói phần mềm 12 tháng',
            unitName: 'Gói',
            quantity: 1,
            unitPrice: 2000000,
            amount: 2000000,
            taxRate: 8,
            taxRateId: 4,
            taxAmount: 159500,
            taxAmountSource: 'external',
            systemCalculatedTaxAmount: 160000,
          },
        ],
        save: jest.fn().mockResolvedValue(true),
        toObject: jest.fn(function () {
          return this;
        }),
      };

      jest.spyOn(Invoice, 'findOne').mockResolvedValue(mockInvoiceDoc);
      jest.spyOn(InvoiceProvider, 'findOne').mockReturnValue({
        lean: jest.fn().mockResolvedValue({
          id: 'IPR-01',
          providerType: 'bkav',
          isActive: true,
        }),
      });
      jest.spyOn(AdapterFactory, 'create').mockReturnValue({
        getInfo: jest.fn().mockResolvedValue({
          success: true,
          crmStatus: INVOICE_STATUSES.ISSUED,
          data: {
            Invoice: {
              InvoiceNo: 1391,
              MTC: 'UBOXSYNC01',
            },
            ListInvoiceDetailsWS: [
              {
                ItemCode: 'SP01',
                ItemName: 'Gói phần mềm 12 tháng',
                UnitName: 'Gói',
                Qty: 1,
                Price: 2000000,
                Amount: 2000000,
                TaxRateID: 4,
                TaxRate: 8,
                TaxAmount: 159500,
                DiscountRate: 0,
                DiscountAmount: 0,
                IsDiscount: false,
                ItemTypeID: 0,
              },
            ],
          },
        }),
      });

      const synced = await InvoiceService.syncFromProvider('INV-EXT-SYNC-01');

      expect(mockInvoiceDoc.save).toHaveBeenCalledTimes(1);
      expect(synced.taxCalculationMode).toBe('external');
      expect(synced.totalTaxAmount).toBe(159500);
      expect(synced.totalSystemTaxAmount).toBe(160000);
      expect(synced.items[0].taxAmountSource).toBe('external');
      expect(synced.items[0].systemCalculatedTaxAmount).toBe(160000);
      expect(synced.items[0].taxAmount).toBe(159500);
    });

    test('externalCreateInvoiceSchema kiểm tra dữ liệu bắt buộc cho Công ty, Hộ kinh doanh, Cá nhân kinh doanh và Khách lẻ', () => {
      // 1. Công ty thiếu email → báo lỗi
      const badCompany = externalCreateInvoiceSchema.validate({
        buyer: {
          type: 'company',
          taxCode: '0101234567',
          unitName: 'Cty ABC',
          address: '123 Cầu Giấy',
        },
        items: [{ itemCode: 'ZB5000', quantity: 1 }],
      });
      expect(badCompany.error).toBeTruthy();

      // 2. Hộ kinh doanh hợp lệ
      const okHousehold = externalCreateInvoiceSchema.validate({
        buyer: {
          type: 'household_business',
          unitName: 'Hộ KD An Bình',
          cccd: '001099888777',
          address: '45 Láng Hạ, Hà Nội',
          email: 'anbinh@gmail.com',
        },
        items: [{ itemCode: 'ZB5000', quantity: 1 }],
      });
      expect(okHousehold.error).toBeUndefined();
      expect(okHousehold.value.buyer.type).toBe('household_business');

      // 3. Cá nhân kinh doanh thiếu CCCD 12 số → báo lỗi
      const badInd = externalCreateInvoiceSchema.validate({
        buyer: {
          type: 'business_individual',
          name: 'Nguyễn Văn C',
          cccd: '12345',
          address: 'Hà Nội',
          email: 'c@gmail.com',
        },
        items: [{ itemCode: 'ZB5000', quantity: 1 }],
      });
      expect(badInd.error).toBeTruthy();

      // 4. Khách lẻ nhập CCCD nhưng thiếu địa chỉ → báo lỗi; không nhập CCCD → hợp lệ
      const badRetailCccd = externalCreateInvoiceSchema.validate({
        buyer: {
          type: 'personal',
          name: 'Khách lẻ',
          cccd: '001099888777',
        },
        items: [{ itemCode: 'ZB5000', quantity: 1 }],
      });
      expect(badRetailCccd.error).toBeTruthy();

      const okRetailMinimal = externalCreateInvoiceSchema.validate({
        buyer: {
          type: 'personal',
          name: 'Trần Thị B',
        },
        items: [{ itemCode: 'ZB5000', quantity: 1 }],
      });
      expect(okRetailMinimal.error).toBeUndefined();
    });
  });
});
