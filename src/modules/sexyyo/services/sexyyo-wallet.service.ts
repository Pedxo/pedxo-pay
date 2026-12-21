import { Injectable, Logger, NotFoundException, OnApplicationBootstrap, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { DataSource, In, MoreThan, Repository } from "typeorm";
import { USER_WALLET_CURRENCIES } from "../utils/wallet-currencies";
import { createSavingWalletWithUniqueNumber } from "../utils/account-number";
import { randomizeSequentialSavingAccounts } from "../utils/randomize-account-numbers";
import { WalletSettlementHold } from "../entities/settlement-hold.entity";
import { Account } from "src/modules/account/entities/account.entity";
import { User } from "src/modules/account/entities/user.entity";
import { AccountTypes, Currency } from "src/modules/account/dto/account.dto";

@Injectable()
export class SexyyoWalletService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SexyyoWalletService.name);

  constructor(
    @InjectRepository(Account) private accountRepo: Repository<Account>,
    @InjectRepository(User) private userRepo?: Repository<User>,
    @Optional() private dataSource?: DataSource
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (
      !this.dataSource ||
      process.env.NODE_ENV === "test" ||
      process.env.SKIP_ACCOUNT_NUMBER_MIGRATION === "true"
    ) {
      return;
    }

    try {
      const result = await randomizeSequentialSavingAccounts(this.dataSource);
      if (result.updated > 0) {
        this.logger.log(
          `Randomized ${result.updated} sequential saving wallet account numbers.`
        );
      }
    } catch (error) {
      this.logger.warn(
        `Sequential wallet account number migration skipped: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  async getUserBalances(userId: number) {
    const accounts = await this.accountRepo.find({
      where: { user_id: userId, type: AccountTypes.SAVING, currency: In(USER_WALLET_CURRENCIES) },
      order: { id: "ASC" },
    });

    const existingCurrencies = new Set(accounts.map((acc) => acc.currency));
    const missingCurrencies = USER_WALLET_CURRENCIES.filter(
      (currency) => !existingCurrencies.has(currency)
    );

    if (missingCurrencies.length > 0) {
      const user = this.userRepo
        ? await this.userRepo.findOne({ where: { id: userId } })
        : null;
      const accountName =
        (user
          ? `${user.first_name || "User"} ${user.last_name || ""}`.trim() ||
            user.email
          : "") ||
        accounts[0]?.account_name ||
        "Pedxo User";

      for (const currency of missingCurrencies) {
        try {
          const saved = await createSavingWalletWithUniqueNumber(this.accountRepo, {
            user_id: userId,
            account_name: accountName,
            currency,
          });
          accounts.push(saved);
        } catch {
          // If a concurrent request provisioned this currency, pick it up below if needed
        }
      }
    }

    const currencySymbols: Record<string, string> = {
      USD: "$",
      NGN: "₦",
      GBP: "£",
      EUR: "€",
      USDT: "₮",
      USDC: "◎",
    };

    const lockedByCurrency = new Map<string, { locked: number; nextReleaseAt: string | null }>();
    if (this.dataSource) {
      try {
        const holds = await this.dataSource.getRepository(WalletSettlementHold).find({
          where: {
            user_id: userId,
            released: false,
            release_at: MoreThan(new Date()),
          },
          order: { release_at: "ASC" },
        });
        for (const h of holds) {
          const prev = lockedByCurrency.get(h.currency) || { locked: 0, nextReleaseAt: null };
          const amt = parseFloat(h.amount?.toString() || "0");
          lockedByCurrency.set(h.currency, {
            locked: Math.round((prev.locked + amt) * 100) / 100,
            nextReleaseAt: prev.nextReleaseAt || new Date(h.release_at).toISOString(),
          });
        }
      } catch {
        // Ignore if table not yet created in isolated unit test
      }
    }

    return accounts.map((acc) => {
      const numBal = parseFloat(acc.balance?.toString() || "0");
      const holdInfo = lockedByCurrency.get(acc.currency);
      const lockedBalance = Math.min(numBal, holdInfo?.locked || 0);
      const withdrawableBalance = Math.max(0, Math.round((numBal - lockedBalance) * 100) / 100);
      const symbol = currencySymbols[acc.currency] || acc.currency;
      return {
        id: acc.id,
        account_number: acc.account_number,
        account_name: acc.account_name,
        currency: acc.currency,
        symbol,
        balance: numBal,
        locked_balance: lockedBalance,
        withdrawable_balance: withdrawableBalance,
        next_release_at: lockedBalance > 0 ? holdInfo?.nextReleaseAt || null : null,
        is_restricted: !!acc.is_restricted,
        restriction_reason: acc.restriction_reason || null,
        formatted_balance: `${symbol}${numBal.toLocaleString("en-US", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`,
      };
    });
  }

  async getDepositInfo(currency: Currency = Currency.USD) {
    const depositDetails: Record<string, any> = {
      USD: {
        currency: "USD",
        instruction: "Transfer USD into this bank account to fund your wallet",
        bank_name: "Lead Bank",
        account_name: "Victor Chukwuma",
        account_number: "216328641937",
        wire_routing: "101019644",
        ach_routing: "101019644",
        account_type: "Checking",
        bank_address: "1801 Main St., Kansas City, MO 64108",
      },
      NGN: {
        currency: "NGN",
        instruction: "Transfer Nigerian Naira (NGN) into this account to fund your wallet",
        bank_name: "Moniepoint Microfinance",
        account_name: "Victor Chukwuma",
        account_number: "6994897832",
      },
      GBP: {
        currency: "GBP",
        instruction: "Transfer British Pounds (GBP) into this account to fund your wallet",
        bank_name: "Clear Junction Limited",
        account_name: "Victor Chukwuma",
        account_number: "42498509",
        iban: "GB92CLJU04130742498509",
        sort_code: "041307",
        swift_code: "CLJUGB21XXX",
        bank_address: "4th Floor Imperial House, 15 Kingsway, London, United Kingdom, WC2B 6UN",
      },
      EUR: {
        currency: "EUR",
        instruction: "Transfer Euro (EUR) into this account to fund your wallet",
        bank_name: "Clear Junction Limited",
        account_name: "Victor Chukwuma",
        account_number: "42498509",
        iban: "GB92CLJU04130742498509",
        sort_code: "041307",
        swift_code: "CLJUGB21XXX",
        bank_address: "4th Floor Imperial House, 15 Kingsway, London, United Kingdom, WC2B 6UN",
      },
      USDT: {
        currency: "USDT",
        instruction: "Send only USDT on the selected network.",
        networks: [
          {
            network: "BEP20",
            address: "0x8890F58360f9958B1bA63205690001a91353c5bf",
          },
          {
            network: "TRC20",
            address: "TVh9hnUCs4XLg6aJ5R2k9A6mqT1JYAEmco",
          },
        ],
      },
      USDC: {
        currency: "USDC",
        instruction: "Send only USDC on the selected network.",
        networks: [
          {
            network: "BEP20",
            address: "0xE2705e201A70C1f2aa1F655591d5E210898b2748",
          },
          {
            network: "Solana",
            address: "4KB2srmHu2neAA6QxvAjb5wbHdU5NAVUo2VfuAB8gn4d",
          },
        ],
      },
    };

    return depositDetails[currency] || depositDetails.USD;
  }
}
