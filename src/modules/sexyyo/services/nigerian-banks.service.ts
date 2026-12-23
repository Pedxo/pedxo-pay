import { BadRequestException, Injectable, Logger } from "@nestjs/common";

export interface NigerianBank {
  name: string;
  code: string;
  slug: string;
}

export interface BankResolveResult {
  resolved: boolean;
  account_number: string;
  account_name?: string;
  bank_code: string;
  bank_name?: string;
  provider?: string;
  requires_manual_name?: boolean;
  message?: string;
}

const FALLBACK_NIGERIAN_BANKS: NigerianBank[] = [
  { name: "Access Bank", code: "044", slug: "access-bank" },
  { name: "Access Bank (Diamond)", code: "063", slug: "access-bank-diamond" },
  { name: "ALAT by WEMA", code: "035A", slug: "alat-by-wema" },
  { name: "Carbon", code: "565", slug: "carbon" },
  { name: "Citibank Nigeria", code: "023", slug: "citibank-nigeria" },
  { name: "Ecobank Nigeria", code: "050", slug: "ecobank-nigeria" },
  { name: "Eyowo", code: "50126", slug: "eyowo" },
  { name: "FairMoney Microfinance Bank", code: "51318", slug: "fairmoney-mfb" },
  { name: "Fidelity Bank", code: "070", slug: "fidelity-bank" },
  { name: "First Bank of Nigeria", code: "011", slug: "first-bank-of-nigeria" },
  { name: "First City Monument Bank (FCMB)", code: "214", slug: "fcmb" },
  { name: "Globus Bank", code: "00103", slug: "globus-bank" },
  { name: "Guaranty Trust Bank (GTBank)", code: "058", slug: "guaranty-trust-bank" },
  { name: "Heritage Bank", code: "030", slug: "heritage-bank" },
  { name: "Jaiz Bank", code: "301", slug: "jaiz-bank" },
  { name: "Keystone Bank", code: "082", slug: "keystone-bank" },
  { name: "Kuda Bank", code: "50211", slug: "kuda-bank" },
  { name: "Lotus Bank", code: "303", slug: "lotus-bank" },
  { name: "Mint Microfinance Bank", code: "50304", slug: "mint-mfb" },
  { name: "Moniepoint Microfinance Bank", code: "50515", slug: "moniepoint-mfb" },
  { name: "OPay Digital Services (OPay)", code: "999992", slug: "paycom" },
  { name: "Optimus Bank", code: "107", slug: "optimus-bank" },
  { name: "PalmPay", code: "999991", slug: "palmpay" },
  { name: "Parallex Bank", code: "104", slug: "parallex-bank" },
  { name: "Polaris Bank", code: "076", slug: "polaris-bank" },
  { name: "PremiumTrust Bank", code: "105", slug: "premiumtrust-bank" },
  { name: "Providus Bank", code: "101", slug: "providus-bank" },
  { name: "Rubies Microfinance Bank", code: "125", slug: "rubies-mfb" },
  { name: "Signature Bank", code: "106", slug: "signature-bank" },
  { name: "Sparkle Microfinance Bank", code: "51310", slug: "sparkle-mfb" },
  { name: "Stanbic IBTC Bank", code: "221", slug: "stanbic-ibtc-bank" },
  { name: "Standard Chartered Bank", code: "068", slug: "standard-chartered-bank" },
  { name: "Sterling Bank", code: "232", slug: "sterling-bank" },
  { name: "SunTrust Bank", code: "100", slug: "suntrust-bank" },
  { name: "TAJ Bank", code: "302", slug: "taj-bank" },
  { name: "Titan Trust Bank", code: "102", slug: "titan-trust-bank" },
  { name: "Union Bank of Nigeria", code: "032", slug: "union-bank-of-nigeria" },
  { name: "United Bank For Africa (UBA)", code: "033", slug: "united-bank-for-africa" },
  { name: "Unity Bank", code: "215", slug: "unity-bank" },
  { name: "VFD Microfinance Bank", code: "566", slug: "vfd" },
  { name: "Wema Bank", code: "035", slug: "wema-bank" },
  { name: "Zenith Bank", code: "057", slug: "zenith-bank" },
];

const BANK_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class NigerianBanksService {
  private readonly logger = new Logger(NigerianBanksService.name);
  private cachedBanks?: { list: NigerianBank[]; expiresAt: number };

  private deduplicateAndSort(banks: NigerianBank[]): NigerianBank[] {
    const byCode = new Map<string, NigerianBank>();
    for (const bank of banks) {
      const code = String(bank.code || "").trim();
      const name = String(bank.name || "").trim();
      if (!code || !name) continue;
      if (!byCode.has(code)) {
        byCode.set(code, {
          name,
          code,
          slug:
            String(bank.slug || "").trim() ||
            name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        });
      }
    }
    return Array.from(byCode.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  async listNigerianBanks(): Promise<NigerianBank[]> {
    if (this.cachedBanks && this.cachedBanks.expiresAt > Date.now()) {
      return this.cachedBanks.list;
    }

    const paystackKey = process.env.PAYSTACK_SECRET_KEY?.trim();
    const paystackHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      ...(paystackKey ? { Authorization: `Bearer ${paystackKey}` } : {}),
    };

    const [paystackResult, publicBanksResult] = await Promise.allSettled([
      fetch("https://api.paystack.co/bank?country=nigeria&perPage=500", {
        headers: paystackHeaders,
        signal: AbortSignal.timeout(5000),
      }).then(async (response) => {
        if (!response.ok) return [] as NigerianBank[];
        const body: any = await response.json();
        if (body?.status && Array.isArray(body?.data) && body.data.length > 0) {
          return body.data
            .filter((item: any) => item?.active !== false && item?.code && item?.name)
            .map((item: any) => ({
              name: String(item.name).trim(),
              code: String(item.code).trim(),
              slug: String(item.slug || "").trim(),
            })) as NigerianBank[];
        }
        return [] as NigerianBank[];
      }),
      fetch("https://nigerianbanks.xyz", {
        signal: AbortSignal.timeout(5000),
      }).then(async (response) => {
        if (!response.ok) return [] as NigerianBank[];
        const body: any = await response.json();
        if (Array.isArray(body) && body.length > 0) {
          return body
            .filter((item: any) => item?.code && item?.name)
            .map((item: any) => ({
              name: String(item.name).trim(),
              code: String(item.code).trim(),
              slug: String(item.slug || "").trim(),
            })) as NigerianBank[];
        }
        return [] as NigerianBank[];
      }),
    ]);

    const combined: NigerianBank[] = [];
    if (paystackResult.status === "fulfilled") {
      combined.push(...paystackResult.value);
    } else {
      this.logger.warn(
        `Paystack bank list fetch failed: ${paystackResult.reason?.message || paystackResult.reason}`,
      );
    }
    if (publicBanksResult.status === "fulfilled") {
      combined.push(...publicBanksResult.value);
    } else {
      this.logger.warn(
        `Public Nigerian banks list fetch failed: ${publicBanksResult.reason?.message || publicBanksResult.reason}`,
      );
    }

    if (combined.length > 0) {
      const sorted = this.deduplicateAndSort([
        ...combined,
        ...FALLBACK_NIGERIAN_BANKS,
      ]);
      this.cachedBanks = {
        list: sorted,
        expiresAt: Date.now() + BANK_CACHE_TTL_MS,
      };
      return sorted;
    }

    return this.deduplicateAndSort(FALLBACK_NIGERIAN_BANKS);
  }

  async resolveAccount(
    accountNumber: string,
    bankCode: string,
  ): Promise<BankResolveResult> {
    const cleanAccount = String(accountNumber || "").trim();
    const cleanCode = String(bankCode || "").trim();

    if (!/^\d{10}$/.test(cleanAccount)) {
      throw new BadRequestException(
        "Account number must be a valid 10-digit NUBAN.",
      );
    }
    if (!cleanCode) {
      throw new BadRequestException("Bank code is required.");
    }

    const banks = await this.listNigerianBanks();
    const matchedBank = banks.find((b) => b.code === cleanCode);

    const paystackKey = process.env.PAYSTACK_SECRET_KEY?.trim();
    if (paystackKey) {
      const url = `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(cleanAccount)}&bank_code=${encodeURIComponent(cleanCode)}`;
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${paystackKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(7000),
      });
      const body: any = await response.json().catch(() => ({}));
      if (response.ok && body?.status && body?.data?.account_name) {
        return {
          resolved: true,
          account_number: cleanAccount,
          account_name: String(body.data.account_name).trim(),
          bank_code: cleanCode,
          bank_name: matchedBank?.name,
          provider: "paystack",
        };
      }
      throw new BadRequestException(
        body?.message ||
          "Could not verify account number with this bank. Please check the account number and selected bank.",
      );
    }

    const flutterwaveKey = process.env.FLUTTERWAVE_SECRET_KEY?.trim();
    if (flutterwaveKey) {
      const response = await fetch(
        "https://api.flutterwave.com/v3/accounts/resolve",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${flutterwaveKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            account_number: cleanAccount,
            account_bank: cleanCode,
          }),
          signal: AbortSignal.timeout(7000),
        },
      );
      const body: any = await response.json().catch(() => ({}));
      if (
        response.ok &&
        body?.status === "success" &&
        body?.data?.account_name
      ) {
        return {
          resolved: true,
          account_number: cleanAccount,
          account_name: String(body.data.account_name).trim(),
          bank_code: cleanCode,
          bank_name: matchedBank?.name,
          provider: "flutterwave",
        };
      }
      throw new BadRequestException(
        body?.message ||
          "Could not verify account number with this bank. Please check the account number and selected bank.",
      );
    }

    const nubanKey = process.env.NUBAN_API_KEY?.trim();
    if (nubanKey) {
      const url = `https://app.nuban.com.ng/api/${encodeURIComponent(nubanKey)}?bank_code=${encodeURIComponent(cleanCode)}&acc_no=${encodeURIComponent(cleanAccount)}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(7000),
      });
      const body: any = await response.json().catch(() => ({}));
      const acctName =
        body?.account_name || (Array.isArray(body) ? body[0]?.account_name : null);
      if (response.ok && acctName) {
        return {
          resolved: true,
          account_number: cleanAccount,
          account_name: String(acctName).trim(),
          bank_code: cleanCode,
          bank_name: matchedBank?.name,
          provider: "nuban",
        };
      }
      throw new BadRequestException(
        body?.message ||
          "Could not verify account number with this bank. Please check the account number and selected bank.",
      );
    }

    return {
      resolved: false,
      requires_manual_name: true,
      account_number: cleanAccount,
      bank_code: cleanCode,
      bank_name: matchedBank?.name,
      message:
        "Automatic bank name lookup requires PAYSTACK_SECRET_KEY (free) in server environment. Enter account holder name manually for now.",
    };
  }
}
