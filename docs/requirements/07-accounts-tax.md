# 07. Accounts and tax

## Model
- **Tax is a plug-in.** Core holds a generic tax engine; a **tax regime plug-in** (15) supplies a country's rules. The admin picks the install's regime in Settings. The public repo ships a template regime for a made-up country and, from stage C1 (after the owner verifies its rules, C35), the Japan regime (below).
- **Accounts are per person.** Each user has their own tax accounts, quota ledger, tax lots and loss carryforward (tax-advantaged accounts such as NISA are per individual by law). The install's regime defines which account types exist.
- Every regime defines a `taxable` account type (the default for timing and leveraged strategies) and any number of tax-advantaged account types.
- A regime declares a version, raised with every rule change, and the official sources of its rules. The install stores the declaration's fingerprint when the admin sets the regime; a declaration changed in anything but its texts is not used until the admin sets it again, which is refused once users have tax data (how a rule change then reaches the install, and rules with effective dates: C37).

## What a regime plug-in declares
| Area | Examples |
|---|---|
| Account types | Key, names (per language), taxable or tax-advantaged |
| Eligibility | Which products an account may hold (e.g. no leveraged ETFs; only products on an authority's designated list), purchase modes (lump sum, periodic only) |
| Regime year and dates | First day of the regime year; which date of a trade places it in a year and which date's tax rate converts it (trade date for now; settlement date needs a declared settlement lag, not built yet; a dividend's year and rate date (ex-date or pay date) and a quota year apart from the trade's year cannot be declared yet: C93) |
| Quotas | Annual and lifetime limits; which limits a sale frees, at what value (book value or proceeds) and from when |
| Tax on gains and income | Rates on realized gains and on dividends per account type |
| Losses | Offsets (against gains, dividends), carryforward length, conditions (e.g. a filing requirement) |
| Foreign dividends | Withholding at source per paying country (a country not listed: withholding unknown, never 0); whether the dividend tax is charged on the gross or the net-of-withholding amount; foreign tax credit availability and its conditions per account type |
| Cost basis | Lot method (e.g. moving average), same-day repurchase rules |
| FX for tax | Which rate applies to purchases, sales and dividends (e.g. TTM, TTS, TTB) |
| Transfers | Whether holdings can move between account types (if not, a "move" is sell + rebuy, with both costs shown) |
| Texts | Every user-facing name and explanation, in the plug-in's language files |

The engine computes; the regime only declares. Rules that cannot be declared with the contract are a reason to extend the contract (at a stage review), never to put country code in core.

## Japan regime (public plug-in from stage C1, the owner's install; not built yet)
- **特定口座 (`taxable`):** where timing and leveraged strategies live.
- **NISA (opt-in per user):** for the steady core and DCA plans. Timing strategies generally do not fit NISA: quota frees up only the following year, and つみたて投資枠 allows periodic purchases only.
- Holdings cannot be moved from 特定口座 into NISA; a "fallback to NISA" means selling (possibly taxable) and rebuying (using quota). The tool shows both costs.

| Rule | NISA 成長投資枠 | NISA つみたて投資枠 | 特定口座 |
|---|---|---|---|
| Leveraged and inverse products | Not eligible (certain funds using derivatives are excluded) | Not eligible | Allowed |
| Eligible products | Listed stocks/ETFs and eligible funds; excluded: stocks designated for delisting or at risk of it (整理・監理銘柄), funds with a trust period under 20 years, monthly-distribution funds, certain funds using derivatives (which ones, and whether each exclusion applies to US-listed ETFs: to confirm, C35) | FSA-designated funds only. Until local fund data exists: labeled ETF proxies from an admin list (C35), each shown as a proxy wherever it appears; with no list, nothing is eligible (the contract's designated-list source is not built yet) | All |
| Purchases | Lump sum or periodic | Periodic (DCA) only | Any |
| Annual quota | ¥2.4M | ¥1.2M | n/a |
| Quota use | A purchase counts at its cost without fees (JSDA NISA Q&A Q34), converted at the trade date's TTS (Q35); fees, and a quota rate other than the purchase rate, cannot be declared yet (C92) | Same | n/a |
| Lifetime limit | ¥18M shared (成長 max ¥12M) | Same shared limit | n/a |
| Quota after a sale | The sold position's book value frees the lifetime limit (and the 成長 ¥12M within it) from the next year, reused only within a later year's annual quota; a sale does not restore the annual quota used that year (措法37の14; JSDA NISA Q&A Q29) | Same | n/a |
| Tax on gains | None | None | 20.315% on realized gains (parts under the table) |
| Tax on dividends | None, only when received through the broker by 株式数比例配分方式; received another way, taxed (措法9の8; JSDA NISA Q&A Q19) | Same | 20.315% (to confirm, C35) |
| Losses | None for tax: a loss on a sale is deemed not to exist, so no offset and no carryforward | Same | Offset against listed-share gains and against listed-share dividends taxed under 申告分離課税 (in-account offset of dividends received in a withholding 特定口座: to confirm, C35); an unused loss is carried forward over the 3 years after the loss year, only with a 確定申告 filed for the loss year and every following year |
| US ETF dividends | 10% US withholding (US-Japan tax treaty art. 10, to confirm, C35); no Japanese tax, so no foreign tax credit (to confirm, C35) | Same | US withholding, then Japanese tax withheld on the amount net of US withholding (措法9の2③ for foreign shares, 8の3④二 for foreign investment trusts; which one applies to a US ETF: to confirm, C35); foreign tax credit only through a 確定申告 |
| Cost basis | Book value for the quota uses the 特定口座 method (to confirm, C35) | Same | 総平均法に準ずる方法 (Income Tax Act Enforcement Order art. 118, to confirm, C35), declared as `moving_average` (the mapping to confirm, C35); same-day order to confirm (C35) |
| Regime year | Calendar year; a purchase counts in the annual quota of its settlement date's year (受渡日, JSDA NISA Q&A Q33; not declarable yet, C93) | Same | Calendar year (to confirm, C35); which date places a sale in a year (trade or settlement): C93 |
| FX for tax | Which rate converts purchases, sales and dividends: to confirm, C35 (basic circular 57の3-2, said to name TTM as the default, not read) | Same | Same |

Rules the Japan regime declares as its sources: NISA, 措法9の8 (dividends) and 37の14 (gains, limits, losses; 9の9 and 37の14の2, which NTA 1535 also cites, are the junior NISA) (NTA tax answer 1535; the FSA NISA page and the JSDA NISA Q&A for quotas and 成長投資枠 exclusions); 特定口座 losses, 措法37の12の2 (NTA 1474); foreign tax credit, 所法95 (NTA 1240); 20.315% = 15% income tax (措法37の11) + 0.315% special reconstruction income tax (2.1% of the income tax, 復興財源確保法 art. 13; on income arising from 2027-01-01, 1.1% reconstruction + 1% defense special income tax (its law and article to confirm, C35), total unchanged) + 5% inhabitant tax (its Local Tax Act article to confirm, C35). Quotes and links for the 20.315%: `docs/strategy-library.md` "Tax and FX". Whether each part is computed and rounded on its own: C92.
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1535.htm "措法9の8、9の9、37の14、37の14の2等"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1535.htm "年間投資上限額は、つみたて投資枠が120万円、成長投資枠が240万円です。"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1535.htm "非課税口座で取得した上場株式等を売却したことにより生じた損失はないものとみなされます。"
- read: https://www.fsa.go.jp/policy/nisa2/about/index.html "上限は1,800万円ですが、成長投資枠はそのうち1,200万円が上限となります。"
- read: https://www.fsa.go.jp/policy/nisa2/about/index.html "商品を売却した場合、翌年以降売却した商品の簿価（取得金額）の分だけ非課税投資枠が復活し、再利用が可能になります。"
- read: https://www.fsa.go.jp/policy/nisa2/about/index.html "①整理・監理銘柄 ②信託期間20年未満、毎月分配型の投資信託およびデリバティブ取引を用いた一定の投資信託等を除外"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1474.htm "措法37の12の2"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1474.htm "（上場株式等に係る配当所得については、申告分離課税を選択したものに限ります。"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1474.htm "その年分の翌年以後3年間にわたり、"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1474.htm "その後の年において連続して"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1240.htm "所法44の3、95、95の2"
- read: https://www.nta.go.jp/taxes/shiraberu/taxanswer/shotoku/1240.htm "居住者に係る外国税額控除の適用を受けるためには、次の書類を確定申告書、修正申告書または更正請求書（以下「申告書等」といいます。）に添付する必要があります。"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第九条の九 "（未成年者口座内の少額上場株式等に係る配当所得の非課税）"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第三十七条の十四の二 "（未成年者口座内の少額上場株式等に係る譲渡所得等の非課税）"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第三十七条の十四 "当該金融商品取引所への上場を廃止することが決定された銘柄又は上場を廃止するおそれがある銘柄として指定されているものその他の政令で定めるものを除く。"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第三十七条の十四 "当該受入期間内に受け入れた上場株式等の取得対価の額の合計額が二百四十万円を超えないもの"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第三十七条の十四 "その不足額は、所得税に関する法令の規定の適用については、ないものとみなす。"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第九条の二 "当該国外株式の配当等の額から当該外国所得税の額に相当する金額を控除した後の金額"
- read: https://laws.e-gov.go.jp/api/1/articles;lawNum=昭和三十二年法律第二十六号;article=第八条の三 "当該国外投資信託等の配当等の額から当該外国所得税の額に相当する金額を控除した後の金額とする。"
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "具体的には、購入した上場株式等の「受渡日」が今年の12月31日以前であることが必要です。" (Q33)
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "約定日の為替レート（対顧客直物電信売相場）で円貨に換算した金額により、年間投資枠の利用金額を計算します。" (Q35)
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "を年間ベースで合算した金額で行うため、購入手数料等は含みません。" (Q34)
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "以外の方式で配当金等を受け取る場合には、非課税とはならず、" (Q19)
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "ある年に一度利用した年間投資枠をその年に再び利用することはできません。" (Q29)
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "減少分は翌年以降に年間投資枠の範囲内で再利用することが可能です" (Q29)
- read: https://www.jsda.or.jp/shijyo/seido/tax/files/202609_nisa_qa.pdf "また、損失の繰越控除（3年間）もできません。" (Q30)

- A quota tracker shows each user's annual and lifetime usage; the tool warns before and blocks any plan that would exceed limits (a user's quota usage, lots and losses from before the install: C94).
- The owner (tax background) verifies all Japan rules, including the FX convention for foreign-currency trades, before the Japan regime is built (stage C1).

## Tax engine
Tax lots; realized gains per switch using the regime's FX convention; loss offsets and carryforward; dividend withholding; quota ledger. Hooks in the backtester from B1; completed in stage C1. Verified with owner-computed golden cases (no second implementation for tax). The template regime has its own golden cases.

## Tax-free vs taxable comparison
- Same period, in the base currency, after tax; taxable strategies on **liquidation value** (how money above the quotas and each window's starting state are treated: C91).
- Rolling 5-year windows showing which approach won and by how much.
- Hybrid view: tax-advantaged core plus taxable satellite.

## Tax optimization (F4, candidate to pull earlier)
Declared by the regime where it applies. For Japan: asset location (what belongs in NISA vs 特定口座 given quota); year-end loss harvesting in 特定口座 (respecting cost-basis averaging rules for same-day repurchases); choosing December vs January for realizing gains.

