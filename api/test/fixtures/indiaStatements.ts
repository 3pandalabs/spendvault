// SYNTHETIC Indian statement layouts for parser tests (2026-12-30). Every name,
// card/account number, reference and amount here is made up; no real customer
// statement was used. Layouts follow the public shape of each bank's e-statement
// (column order, date style, Cr/Dr markers, Indian digit grouping) as the PDF text
// comes out of itemsToLines (columns separated by 2+ spaces) or as the bank's
// "XLS" download (an HTML table).

// ---------------------------------------------------------------- credit cards

/** SBI Card: "dd Mon yy" dates, amounts end in " D" (debit) or " C" (credit). */
export const SBI_CARD = `SBI Card
Statement for SBI Card ELITE
Name  TEST CUSTOMER ONE
Credit Card Number  XXXX XXXX XXXX 9012
Statement Date  15 Nov 2026
Payment Due Date  05 Dec 2026
Statement Period : 16 Oct 26 to 15 Nov 26
Previous Balance    Payments, Reversals & other Credits    Purchases & Other Debits    Fee, Taxes & Interest Charges    Total Outstanding
4,500.00            4,800.00                               6,780.00                    0.00                             6,480.00
Total Amount Due  ₹ 6,480.00
Minimum Amount Due  ₹ 340.00
Credit Limit  ₹ 1,50,000.00
TRANSACTIONS FOR TEST CUSTOMER ONE
Date         Transaction Details                                   Amount (₹)
18 Oct 26    PAYMENT RECEIVED 000000000001 - THANK YOU               4,500.00 C
20 Oct 26    BIG BAZAAR MUMBAI IN                                    2,150.00 D
25 Oct 26    IRCTC WWW IRCTC CO IN NEW DELHI                         1,830.00 D
02 Nov 26    PVR CINEMAS PUNE IN                                       800.00 D
09 Nov 26    MAKEMYTRIP INDIA PVT LTD GURGAON                        2,000.00 D
11 Nov 26    AMAZON SELLER SERVICES BANGALORE                          300.00 C
`;
// 4,500 + (2,150 + 1,830 + 800 + 2,000 = 6,780) − (4,500 + 300) = 6,480

/** Axis Bank card: dd/mm/yyyy, merchant category column, amounts end in " Dr" / " Cr". */
export const AXIS_CARD = `AXIS BANK
Credit Card Statement
Card No.  5321 XXXX XXXX 3456
Statement Period  01/10/2026 - 31/10/2026
Payment Due Date  20/11/2026
Total Payment Due    Minimum Payment Due    Statement Date
3,519.00 Dr          180.00 Dr              31/10/2026
Previous Balance  1,200.00 Dr
Credit Limit  2,00,000.00
DATE          TRANSACTION DETAILS                         MERCHANT CATEGORY      AMOUNT (Rs.)
03/10/2026    BBPS PAYMENT RECEIVED                                              1,200.00 Cr
07/10/2026    DMART AVENUE SUPERMARTS THANE               GROCERY                1,349.00 Dr
14/10/2026    HP PETROL PUMP KHARGHAR                     FUEL                   2,000.00 Dr
19/10/2026    MYNTRA DESIGNS BANGALORE                    APPAREL                  499.00 Dr
22/10/2026    MYNTRA DESIGNS BANGALORE REFUND             APPAREL                  499.00 Cr
28/10/2026    SPOTIFY INDIA                               ENTERTAINMENT            170.00 Dr
`;
// 1,200 + (1,349 + 2,000 + 499 + 170 = 4,018) − (1,200 + 499) = 3,519

/** Kotak card: dd/mm/yyyy, plain amounts with "Cr" on credits, a transaction on page 2 after a page footer. */
export const KOTAK_CARD = `Kotak Mahindra Bank
Credit Card Statement
Primary Card Number  4166 XXXX XXXX 7788
Statement Date  12/11/2026
Payment Due Date  02/12/2026
Total Amount Due  Rs. 5,610.50
Minimum Amount Due  Rs. 290.00
Previous Amount Due  Rs. 2,000.00
Date          Transaction details                                    Amount (Rs.)
14/10/2026    PAYMENT RECEIVED - NEFT                                 2,000.00 Cr
16/10/2026    ZEPTO MARKETPLACE BENGALURU                               612.50
21/10/2026    APOLLO PHARMACY HYDERABAD                               1,248.00
Page 1 of 2
Date          Transaction details                                    Amount (Rs.)
03/11/2026    JIO PREPAID RECHARGE                                      749.00
08/11/2026    TATA CLIQ MUMBAI                                        3,001.00
`;
// 2,000 + (612.50 + 1,248 + 749 + 3,001 = 5,610.50) − 2,000 = 5,610.50

// ---------------------------------------------------------------- bank accounts

/** HDFC Bank savings account PDF: dd/mm/yy, Withdrawal / Deposit / Closing Balance columns. */
export const HDFC_BANK = `HDFC BANK Ltd.
Statement of account
Account No :50100000004321
Statement From : 01/10/2026 To : 31/10/2026
Opening Balance  20,000.00
Date        Narration                                         Chq./Ref.No.          Value Dt    Withdrawal Amt.    Deposit Amt.    Closing Balance
01/10/26    UPI-ZOMATO-ZOMATO@HDFC-HDFC0000001-628800000001   0000628800000001      01/10/26    356.00                             19,644.00
            -FOOD ORDER
04/10/26    NEFT CR-TEST EMPLOYER PVT LTD-SALARY OCT 2026     N277260000000002      04/10/26                       75,000.00       94,644.00
09/10/26    POS 416021XXXXXX1234 RELIANCE SMART               0000000000000003      09/10/26    2,345.60                           92,298.40
15/10/26    ACH D- TP ACH TEST MUTUAL FUND-SIP                0000000000000004      15/10/26    5,000.00                           87,298.40
31/10/26    CREDIT INTEREST CAPITALISED                       0000000000000005      31/10/26                       212.00          87,510.40
STATEMENT SUMMARY :-
Opening Balance    Dr Count    Cr Count    Debits       Credits      Closing Bal
20,000.00          3           2           7,701.60     75,212.00    87,510.40
`;
// 20,000 − (356 + 2,345.60 + 5,000) + (75,000 + 212) = 87,510.40

/** ICICI Bank savings account PDF: rows start with a serial number, then value date and transaction date. */
export const ICICI_BANK = `ICICI Bank
Detailed Statement
Account Number  000401000099
Transaction Period : From 01/10/2026 To 31/10/2026
S No.  Value Date    Transaction Date    Cheque Number    Transaction Remarks                         Withdrawal Amount (INR )    Deposit Amount (INR )    Balance (INR )
1      02/10/2026    02/10/2026          -                UPI/628811111111/SWIGGY/swiggy@icici/Pay    425.00                      0.00                     9,575.00
2      05/10/2026    05/10/2026          -                NEFT-TEST COMPANY LTD-SALARY                0.00                        60,000.00                69,575.00
3      12/10/2026    12/10/2026          000123           CHQ PAID-TEST LANDLORD RENT                 18,000.00                   0.00                     51,575.00
4      20/10/2026    20/10/2026          -                ATM/CASH WDL/MUMBAI ANDHERI                 3,000.00                    0.00                     48,575.00
`;
// opening (not printed) 10,000 − 425 + 60,000 − 18,000 − 3,000 = 48,575

/** SBI savings account as the "XLS" download (an HTML table). */
export const SBI_BANK_XLS_HTML = `<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>
<table>
<tr><td>Account Name</td><td>:</td><td>TEST CUSTOMER TWO</td></tr>
<tr><td>Account Number</td><td>:</td><td>_00000098765432109</td></tr>
<tr><td>Start Date</td><td>:</td><td>1 Oct 2026</td></tr>
<tr><td>End Date</td><td>:</td><td>31 Oct 2026</td></tr>
</table>
<table>
<tr><th>Txn Date</th><th>Value Date</th><th>Description</th><th>Ref No./Cheque No.</th><th>Debit</th><th>Credit</th><th>Balance</th></tr>
<tr><td>2 Oct 2026</td><td>2 Oct 2026</td><td>TO TRANSFER-UPI/DR/628822222222/BIGBASKET/YESB</td><td>TRANSFER TO 4897</td><td>1,245.00</td><td>&nbsp;</td><td>48,755.00</td></tr>
<tr><td>7 Oct 2026</td><td>7 Oct 2026</td><td>BY TRANSFER-NEFT*TEST EMPLOYER*SALARY</td><td>TRANSFER FROM 1234</td><td>&nbsp;</td><td>1,10,000.00</td><td>1,58,755.00</td></tr>
<tr><td>18 Oct 2026</td><td>18 Oct 2026</td><td>ATM WDL-ATM CASH 9999 PUNE</td><td>&nbsp;</td><td>5,000.00</td><td>&nbsp;</td><td>1,53,755.00</td></tr>
</table></body></html>`;

/** Axis Bank savings account PDF: Tran Date / Chq No / Particulars / Debit / Credit / Balance / Init. Br (branch code at the end). */
export const AXIS_BANK = `AXIS BANK
Statement of Axis Account No :923010000012345 for the period (From : 01-10-2026 To : 31-10-2026)
Tran Date     Chq No    Particulars                                  Debit         Credit        Balance        Init. Br
              OPENING BALANCE                                                                    15,000.00
03-10-2026              UPI/P2M/628833333333/BLINKIT/Payment         512.00                      14,488.00      1234
10-10-2026              NEFT/TESTCORP/SALARY OCT                                   80,000.00     94,488.00      1234
18-10-2026              ECS/TEST INSURANCE CO/PREMIUM                2,400.00                    92,088.00      1234
TRANSACTION TOTAL                                                    2,912.00      80,000.00
CLOSING BALANCE                                                                                  92,088.00
`;

/** Kotak savings account PDF: Withdrawal (Dr) / Deposit (Cr) / Balance with "(Cr)" after the balance. */
export const KOTAK_BANK = `Kotak Mahindra Bank
Account Statement
Account No. 7412000000
Period 01 Oct 2026 - 31 Oct 2026
Date           Narration                                Chq/Ref No           Withdrawal (Dr)    Deposit (Cr)    Balance
               Opening Balance                                                                                 5,000.00(Cr)
01 Oct 2026    UPI/TEST FRIEND/628844444444/Lunch       UPI-628844444444                        350.00          5,350.00(Cr)
06 Oct 2026    IMPS-TEST PAYER-RENT SHARE               IMPS-000000000006                       12,000.00       17,350.00(Cr)
11 Oct 2026    UPI/AMAZON/628855555555/Order            UPI-628855555555     1,799.00                           15,551.00(Cr)
`;

/** ICICI Bank savings account as the "XLS" download (HTML table, serial column, "(INR )" headers). */
export const ICICI_BANK_XLS_HTML = `<table border="1">
<tr><td colspan="8">DETAILED STATEMENT</td></tr>
<tr><td>Account Number</td><td>000401000099 ( INR ) - TEST CUSTOMER THREE</td></tr>
<tr><td>Transactions List - TEST CUSTOMER THREE (INR) - 000401000099</td></tr>
<tr><td>S No.</td><td>Value Date</td><td>Transaction Date</td><td>Cheque Number</td><td>Transaction Remarks</td><td>Withdrawal Amount (INR )</td><td>Deposit Amount (INR )</td><td>Balance (INR )</td></tr>
<tr><td>1</td><td>02/10/2026</td><td>02/10/2026</td><td>-</td><td>UPI/628811111111/SWIGGY/swiggy@icici/Pay</td><td>425.00</td><td>0.00</td><td>9,575.00</td></tr>
<tr><td>2</td><td>13/10/2026</td><td>13/10/2026</td><td>-</td><td>NEFT-TEST COMPANY LTD-SALARY</td><td>0.00</td><td>60,000.00</td><td>69,575.00</td></tr>
<tr><td>3</td><td>20/10/2026</td><td>20/10/2026</td><td>-</td><td>BIL/ONL/000000000001/TEST ELECTRICITY BOARD</td><td>1,234.50</td><td>0.00</td><td>68,340.50</td></tr>
</table>`;
