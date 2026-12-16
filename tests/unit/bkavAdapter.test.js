const BkavAdapter = require('../../src/modules/invoice/adapters/BkavAdapter');
const { BKAV_CMD_TYPES, BKAV_TAX_RATE_IDS } = require('../../src/core/constants/invoice');

const makeAdapter = (cmdType) =>
  new BkavAdapter({
    bkav: {
      partnerGUID: '00000000-0000-0000-0000-000000000001',
      partnerToken: `${Buffer.alloc(32, 1).toString('base64')}:${Buffer.alloc(16, 2).toString('base64')}`,
      endpoint: 'https://wsdemo.ehoadon.vn/WSPublicEHoaDon.asmx',
      cmdType,
    },
  });

describe('BkavAdapter (offline)', () => {
  describe('_buildDetailsList — TaxRateID/TaxRate chuẩn BKAV', () => {
    const adapter = makeAdapter(112);
    const build = (taxRate, extra = {}) =>
      adapter._buildDetailsList({
        items: [{ itemName: 'A', quantity: 1, unitPrice: 100, amount: 100, taxRate, taxAmount: 10, ...extra }],
      })[0];

    test.each([
      [0, BKAV_TAX_RATE_IDS.TAX_0],
      [5, BKAV_TAX_RATE_IDS.TAX_5],
      [8, BKAV_TAX_RATE_IDS.TAX_8],
      [10, BKAV_TAX_RATE_IDS.TAX_10],
      [-1, 4],
      [-2, 5],
    ])('taxRate %p → TaxRateID %p', (rate, id) => {
      const row = build(rate);
      expect(row.TaxRateID).toBe(id);
      expect(row.TaxRate).toBe(rate);
    });

    test('KCT/KKK/0% không có tiền thuế', () => {
      expect(build(-1).TaxAmount).toBe(0);
      expect(build(-2).TaxAmount).toBe(0);
      expect(build(0).TaxAmount).toBe(0);
      expect(build(10).TaxAmount).toBe(10);
    });

    test('chiết khấu tổng chỉ thêm khi chưa có dòng isDiscount', () => {
      const withTotal = adapter._buildDetailsList({
        totalDiscountAmount: 50,
        items: [{ itemName: 'A', amount: 100, taxRate: 10 }],
      });
      expect(withTotal).toHaveLength(2);
      expect(withTotal[1].IsDiscount).toBe(true);
      expect(withTotal[1].Amount).toBe(50);

      const already = adapter._buildDetailsList({
        totalDiscountAmount: 50,
        items: [{ itemName: 'A', amount: 100, taxRate: 10 }, { itemName: 'CK', amount: 50, isDiscount: true, taxRate: 10 }],
      });
      expect(already).toHaveLength(2);
    });

    test('giữ nguyên ItemTypeID 15 (KM), 21 (Xe) và chuyển 30 (CK) thành 0 + IsDiscount=true theo Phụ lục 6 FAQ', () => {
      const rows = adapter._buildDetailsList({
        items: [
          { itemName: 'Hàng KM', itemTypeId: 15, taxRate: 0 },
          { itemName: 'Xe ô tô', itemTypeId: 21, taxRate: 10, userDefineDetails: '[{"FieldName":"SKhung","FieldValue":"123"}]' },
          { itemName: 'Chiết khấu', itemTypeId: 30, amount: 50, taxRate: 0 },
        ],
      });
      expect(rows[0].ItemTypeID).toBe(15);
      expect(rows[0].IsDiscount).toBe(false);
      expect(rows[1].ItemTypeID).toBe(21);
      expect(rows[2].ItemTypeID).toBe(0);
      expect(rows[2].IsDiscount).toBe(true);
    });
  });

  describe('_determineCmdType', () => {
    test('111 được đổi sang 112 (CRM luôn gửi InvoiceNo=0)', () => {
      expect(makeAdapter(111)._determineCmdType({})).toBe(BKAV_CMD_TYPES.CREATE_112);
    });
    test('thay thế / điều chỉnh khi BKAV cấp số → 123 / 124', () => {
      const a = makeAdapter(112);
      expect(a._determineCmdType({ relationType: 'replacement' })).toBe(123);
      expect(a._determineCmdType({ relationType: 'adjustment' })).toBe(124);
    });
    test('thay thế / điều chỉnh khi chưa cấp số → 120 / 121', () => {
      const a = makeAdapter(110);
      expect(a._determineCmdType({ relationType: 'replacement' })).toBe(120);
      expect(a._determineCmdType({ relationType: 'adjustment' })).toBe(121);
    });
  });

  describe('download', () => {
    test('dùng 808 theo PartnerInvoiceStringID và trả base64 PDF', async () => {
      const a = makeAdapter(112);
      a._execCommand = jest.fn().mockResolvedValue({ success: true, data: [{ PDF: 'QUJD', XML: null }] });
      const res = await a.download({ id: 'INV1', lookupCode: 'MTC1' }, 'pdf');
      expect(a._execCommand).toHaveBeenCalledWith({ CmdType: 808, CommandObject: 'INV1' });
      expect(res).toEqual({ success: true, format: 'pdf', base64: 'QUJD' });
    });

    test('fallback sang 813 theo mã tra cứu khi 809 không có dữ liệu', async () => {
      const a = makeAdapter(112);
      a._execCommand = jest
        .fn()
        .mockResolvedValueOnce({ success: true, data: [{ XML: null }] })
        .mockResolvedValueOnce({ success: true, data: [{ XML: 'PHhtbC8+' }] });
      const res = await a.download({ id: 'INV1', lookupCode: 'MTC1' }, 'xml');
      expect(a._execCommand).toHaveBeenLastCalledWith({ CmdType: 813, CommandObject: 'MTC1' });
      expect(res.base64).toBe('PHhtbC8+');
    });

    test('fallback sang 803 theo InvoiceGUID khi 808 và 811 không có dữ liệu', async () => {
      const a = makeAdapter(112);
      a._execCommand = jest
        .fn()
        .mockResolvedValueOnce({ success: true, data: [{ PDF: null }] })
        .mockResolvedValueOnce({ success: true, data: [{ PDF: null }] })
        .mockResolvedValueOnce({ success: true, data: [{ PDF: 'UERGX0dVSUQ=' }] });
      const res = await a.download({ id: 'INV1', lookupCode: 'MTC1', providerInvoiceGUID: 'GUID-123' }, 'pdf');
      expect(a._execCommand).toHaveBeenLastCalledWith({ CmdType: 803, CommandObject: 'GUID-123' });
      expect(res).toEqual({ success: true, format: 'pdf', base64: 'UERGX0dVSUQ=' });
    });

    test('thất bại khi BKAV không trả file', async () => {
      const a = makeAdapter(112);
      a._execCommand = jest.fn().mockResolvedValue({ success: false, error: 'boom' });
      const res = await a.download({ id: 'INV1' }, 'pdf');
      expect(res.success).toBe(false);
    });
  });

  describe('_buildBkavBuyerFields (4 nhóm đối tượng)', () => {
    const a = makeAdapter(112);

    test('Khách lẻ thiếu thông tin → BuyerName="Bán cho người tiêu dùng", để trống MST/CCCD/Tên đơn vị/Địa chỉ', () => {
      const res = a._buildBkavBuyerFields({
        type: 'personal',
        name: 'Nguyễn Văn A',
        phone: '0901234567',
        code: 'KH009',
      });
      expect(res.BuyerCode).toBe('KH009');
      expect(res.BuyerName).toBe('Bán cho người tiêu dùng');
      expect(res.BuyerTaxCode).toBe('');
      expect(res.CCCD).toBe('');
      expect(res.BuyerUnitName).toBe('');
      expect(res.BuyerAddress).toBe('');
    });

    test('Khách lẻ đủ thông tin (CCCD + Họ tên + Địa chỉ) → đẩy BuyerName, CCCD, BuyerAddress, giữ BuyerCode thật', () => {
      const res = a._buildBkavBuyerFields({
        type: 'personal',
        code: 'KH001',
        name: 'Trần Thị B',
        cccd: '001099888777',
        address: '123 Cầu Giấy, Hà Nội',
      });
      expect(res.BuyerCode).toBe('KH001');
      expect(res.BuyerName).toBe('Trần Thị B');
      expect(res.BuyerTaxCode).toBe('');
      expect(res.CCCD).toBe('001099888777');
      expect(res.BuyerUnitName).toBe('');
      expect(res.BuyerAddress).toBe('123 Cầu Giấy, Hà Nội');
    });

    test('Cá nhân kinh doanh → BuyerName=Họ tên, BuyerTaxCode=CCCD 12 số, CCCD="", BuyerUnitName=""', () => {
      const res = a._buildBkavBuyerFields({
        type: 'business_individual',
        name: 'Lê Văn C',
        cccd: '001088777666',
        address: '45 Lê Lợi, Q1, TP.HCM',
        email: 'c@shop.vn',
      });
      expect(res.BuyerName).toBe('Lê Văn C');
      expect(res.BuyerTaxCode).toBe('001088777666');
      expect(res.CCCD).toBe('');
      expect(res.BuyerUnitName).toBe('');
      expect(res.BuyerAddress).toBe('45 Lê Lợi, Q1, TP.HCM');
    });

    test('Hộ kinh doanh → BuyerName="", BuyerTaxCode=CCCD chủ hộ 12 số, CCCD="", BuyerUnitName=Tên hộ KD', () => {
      const res = a._buildBkavBuyerFields({
        type: 'household_business',
        name: 'Chủ hộ D',
        unitName: 'HỘ KINH DOANH D',
        cccd: '001077666555',
        address: '78 Hai Bà Trưng, Hà Nội',
        email: 'hkd@gmail.com',
      });
      expect(res.BuyerName).toBe('');
      expect(res.BuyerTaxCode).toBe('001077666555');
      expect(res.CCCD).toBe('');
      expect(res.BuyerUnitName).toBe('HỘ KINH DOANH D');
      expect(res.BuyerAddress).toBe('78 Hai Bà Trưng, Hà Nội');
    });

    test('Công ty → BuyerName="", BuyerTaxCode=MST 10/13 số, CCCD="", BuyerUnitName=Tên công ty', () => {
      const res = a._buildBkavBuyerFields({
        type: 'company',
        name: 'Người đại diện',
        unitName: 'CÔNG TY TNHH XYZ',
        taxCode: '0101234567-001',
        address: '99 Trần Hưng Đạo, Hà Nội',
        email: 'ketoan@xyz.vn',
      });
      expect(res.BuyerName).toBe('');
      expect(res.BuyerTaxCode).toBe('0101234567-001');
      expect(res.CCCD).toBe('');
      expect(res.BuyerUnitName).toBe('CÔNG TY TNHH XYZ');
      expect(res.BuyerAddress).toBe('99 Trần Hưng Đạo, Hà Nội');
    });
  });
});

