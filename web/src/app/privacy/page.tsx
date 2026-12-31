import type { Metadata } from "next";
import { A, H3, LegalPage, Mail, Section, UL } from "@/components/legal";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "What SpendVault collects from your bank and card statements and receipts, how it's protected, who processes it, and how to export or delete it.",
  alternates: { canonical: "/privacy" },
};

// Org public inbox for privacy and data requests (US state-law requests + DPDP grievances).
const PRIVACY_EMAIL = "3pandas@3pandalabs.com";

const TOC = [
  { id: "summary", title: "The short version" },
  { id: "collect", title: "What we collect" },
  { id: "not-collect", title: "What we never collect" },
  { id: "use", title: "How we use it" },
  { id: "partner-offers", title: "Partner offers" },
  { id: "processors", title: "Who processes it for us" },
  { id: "security", title: "How it's protected" },
  { id: "retention", title: "How long we keep it" },
  { id: "us-rights", title: "Your rights in the US" },
  { id: "rights", title: "Your rights in India (DPDP Act)" },
  { id: "children", title: "Children" },
  { id: "changes", title: "Changes" },
  { id: "contact", title: "Contact and grievances" },
];

export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy Policy"
      updated="December 30, 2026"
      toc={TOC}
      intro={
        <>
          <p>
            SpendVault is a service of 3PandaLabs LLC, a New Jersey limited liability company (&ldquo;3PandaLabs&rdquo;, &ldquo;we&rdquo;,
            &ldquo;us&rdquo;). It reads the bank and credit-card statements and the receipts you choose to send it and turns them into a spending
            dashboard.
            Because that is financial data, this policy is specific about exactly what we touch.
          </p>
        </>
      }
    >
      <Section id="summary" title="1. The short version">
        <UL>
          <li>
            We only see what you send us: emails your Gmail filter forwards, files and receipt photos you upload or share, and files you send on
            WhatsApp.
          </li>
          <li>
            We never ask for, and never have, your bank or card login. We can&apos;t move money. If you choose the optional bank connection,
            you sign in with your bank through Stripe or Teller, never through us; see <A href="#bank-connections">Bank connections</A>.
          </li>
          <li>Original statement files and receipt images are encrypted while stored and deleted after we read them, unless you turn that off in Settings.</li>
          <li>PDF passwords are encrypted and never shown back to anyone, including you.</li>
          <li>
            We never sell your data or share your statements with anyone. We may show you offers from partners that match your spending; see{" "}
            <A href="#partner-offers">Partner offers</A>. You can export or delete everything at any time.
          </li>
          <li>
            PennyVault, our saving-habits app, signs you in with your SpendVault account. Everything it shows (your goals and saving rules)
            is stored here in SpendVault under this policy; PennyVault keeps nothing on its own servers. Deleting your SpendVault account
            deletes it for both.
          </li>
          <li>
            US residents: see <A href="#us-rights">Your rights in the US</A>. India users: see{" "}
            <A href="#rights">Your rights in India</A>.
          </li>
        </UL>
      </Section>

      <Section id="collect" title="2. What we collect">
        <H3>Account details</H3>
        <p>
          Your name, email address and a hashed password (we can&apos;t read it). Your settings, such as alert emails, base currency, whether
          you want the weekly or monthly summary email, and your time zone (taken from your browser so reminders and summaries use your local
          date). If you use Better deals, also an optional ZIP code you choose to enter.
        </p>
        <H3>Forwarded statement emails</H3>
        <p>
          Each account gets a private forwarding address. When an email arrives there, we store its sender, subject, date and attachments
          (statement PDFs, CSV or Excel files, or the body of a transaction alert) long enough to read them. We also capture Gmail&apos;s
          forwarding confirmation code so we can show it to you during setup.
        </p>
        <H3>Uploaded and shared files</H3>
        <p>
          Statement files and receipt photos you upload or take with your camera in the web app, share from your phone&apos;s share sheet, or
          send to our WhatsApp number.
        </p>
        <H3>Receipts</H3>
        <p>
          Receipt photos, invoice or e-bill PDFs, and order or payment confirmation emails you send us (by camera, upload, share, WhatsApp or
          forwarding). We store the original encrypted, as described in section 7. From each receipt we extract the shop name, purchase date,
          total, tax, currency and its line items (item name, quantity, price and a category for each item, which you can change, plus a
          generic product name and package size used to recognise the same item on your other receipts), and we record which of your
          transactions it matches. Price comparisons (&quot;Could this be cheaper?&quot;) use only your own receipts; no other user&apos;s
          prices and no outside price data. If you type a receipt&apos;s details in yourself, we store what you enter.
        </p>
        <H3>Extracted transactions</H3>
        <p>
          From those documents we extract transaction date, description, merchant, amount, debit or credit, the card or account it belongs to
          (bank name and last 4 digits only), and statement totals and balances (opening and closing balance, used to check that every line
          was read and for net worth). For credit-card statements we also store the payment due date, minimum payment due and credit limit,
          to remind you before a payment is due and show how much of your limit you&apos;re using. We assign each transaction a category, which
          you can change.
        </p>
        <H3>Cash spends you add (only if you add them)</H3>
        <p>
          Transactions you type in yourself: date, amount, where you spent it, category, which account (a &ldquo;Cash&rdquo; account we create
          for you, or one of your cards or bank accounts), and any note or tags. They&apos;re marked as added by hand.
        </p>
        <H3>Your notes, tags, splits and rules</H3>
        <p>
          Tags (including tax tags such as tax-deductible, business or HSA/FSA eligible) and notes you add to transactions or receipt items,
          how you split a transaction across categories, and the merchant category rules you create.
        </p>
        <H3>Returns, warranties and refunds</H3>
        <p>
          A return window you set for a receipt, a warranty end date you enter, purchases you mark as returned, and which later credit we
          matched as the refund. Typical store return windows come from a built-in table; we don&apos;t contact stores.
        </p>
        <H3>Savings goals (only if you add them)</H3>
        <p>Each goal&apos;s name, emoji and type if you pick them, target amount and date, and the contributions you log. SpendVault doesn&apos;t move money.</p>
        <p>
          Saving rules you set (a merchant word or category, a minimum, an amount or percent, a schedule, a round-up size, a baseline, and
          which goal) are stored too, along with the weeks you used a streak freeze. They only read your transactions to keep a tally; they
          never move money or contact your bank.
        </p>
        <p>
          If you add a goal account, we store its name, the bank or app you name, a web link you give us (https only; we never open it), which
          of your SpendVault accounts it is if you pick one, and the day you set it. For habit rules we store the date of each &ldquo;I did
          it&rdquo; tap. We look for transfers into the goal account in transactions you already gave us and only suggest them; when you
          confirm or dismiss one, we store that choice, the amount and which transactions it was, and a confirmed one becomes a goal
          contribution. Nothing is recorded unless you confirm, and we never start, move or hold money.
        </p>
        <p>
          PennyVault safety settings and plans you set are stored with your account: a weekly limit, whether your rules are paused (and the
          days they were paused), a balance floor and which linked checking account it watches (we only read the balance we already have;
          we never ask your bank for a new one for this), a round-up multiplier, and your payday split (a percent or amount per goal). For
          &ldquo;maybe buy&rdquo; goals we store the item you type, your decide-by date and your decision; for bill funds, how often the bill
          comes due and, each time you mark it paid, when that cycle ran, its due date and what you had saved.
        </p>
        <p>
          Weather rules (US only, only if you set one up): we store the place you choose for them, as the city name you enter and its
          location rounded to about 1 km (2 decimal places), plus the rule&apos;s condition and temperature. Once a day our server asks the
          US National Weather Service for the previous day&apos;s observations near that rounded location and keeps the day&apos;s summary
          (rain, snow, high and low) in a table shared by everyone at the same rounded location, with no user attached. The Weather Service
          gets only the rounded coordinates, never your name, email, account or anything about you. You can clear the place at any time; deleting your account deletes it.
        </p>
        <p>
          Budget month: we store when your month starts (the 1st, a day you pick, or payday). For payday we work it out each time from income
          already in your transactions; nothing extra is collected. Fixed vs variable totals, suggested budget targets, and price-rise and
          double-charge alerts are worked out from those same transactions.
        </p>
        <p>
          Cards: we store the card utilization alert level you pick, a purchase APR you type in for a card, and the APR printed on a card
          statement when we can read it. If you track a sign-up bonus, we store the bonus description you type, the spend target, the start
          date and the deadline. Closing dates, utilization, interest estimates, fees by card and bonus progress are worked out from your
          statements and transactions; the balance-transfer calculator keeps nothing you type into it.
        </p>
        <H3>Ask SpendVault (only if you use it)</H3>
        <p>
          We record that you asked a question and how many AI tokens it used, so we can apply the daily limit and watch costs. We don&apos;t
          store your questions or the answers. If you use &ldquo;Report&rdquo; on an answer, we email ourselves the reason you picked, your
          comment (if any), your account id and the time, so we can look into it. The question and the answer aren&apos;t included.
        </p>
        <H3>PennyVault habit coach (only if you use it)</H3>
        <p>
          Like Ask SpendVault, we record that you asked the coach a question and how many AI tokens it used (for its own daily limit), never
          the question or the answer. The coach only reads your own saving rules, streak, goals and rule-hit totals, never your
          transactions or merchants. It doesn&apos;t give advice about products, banks, investing, loans or taxes.
        </p>
        <H3>PennyVault notifications (only if you turn them on)</H3>
        <p>
          If you allow notifications in your browser, we store the push address your browser gives us (a web address at your
          browser&apos;s push service, plus two encryption keys) so we can send you the weekly saving-rules total and a reminder when your
          no-spend streak is at risk. The message is encrypted so only your browser can read it; the push service (Google, Mozilla, Apple or
          Microsoft, depending on your browser) only delivers it. Turn notifications off in Settings or in your browser at any time. We
          delete the push address when you unsubscribe that browser, when the push service tells us it no longer works, or when you delete
          your account.
        </p>
        <H3>Friend challenges (only if you use them)</H3>
        <p>
          If you start a challenge, we store its name, type, target and dates, and the email addresses you invite (with a one-time join link
          kept as a hash), and email them the invite. The invite doesn&apos;t include any amounts. If you join, the other members see only
          your display name and your progress as a percent (or done / not done), worked out from your own data: never amounts, merchants,
          categories, your rules or your goal&apos;s name. Leave at any time and your membership and progress are deleted from the challenge.
        </p>
        <H3>PennyVault streaks, reminders and settings</H3>
        <p>
          PennyVault keeps a small settings file for you (streak type, your weekly saving bar, milestones and quests you&apos;ve unlocked,
          points, and reminder settings). Points are just for fun: they can&apos;t be redeemed for anything. We record when you last opened
          PennyVault so a daily reminder (only if you turn reminders and notifications on) arrives about a day after your last visit, between
          9am and 9pm your time and never in the quiet hours you set. When a streak breaks we note when we saw it, so you can repair it within
          48 hours by saving something.
        </p>
        <H3>Accountability partner (only if you invite one)</H3>
        <p>
          You can ask one person to cheer you on. We store their email address (and, if they accept while signed in to PennyVault with that
          address, their account, so we can also send them a notification). We email them an invite with your display name. If they accept,
          they hear from us only when your saving streak breaks, when you pause a saving rule (at most once a day), or when you buy something
          on your Maybuy list before the wait you set is over. They never see amounts, balances, purchases, merchants, goal names or your
          rules. Every email has an unsubscribe link; you can remove your partner and they can leave at any time, and the record is deleted.
        </p>
        <H3>Friend streaks (only if you use them)</H3>
        <p>
          You can invite up to five friends by email (the invite link is kept as a hash and the email has a decline link). Once a friend joins
          with that email address, each of you sees only the other&apos;s display name and how many days in a row you both saved something
          or logged a saving habit, worked out from your own activity: never amounts or what you saved toward. Either of you can end it at any
          time, and the record is deleted.
        </p>
        <H3>Budgets and net worth (only if you add them)</H3>
        <p>
          Monthly budgets you set (and whether unspent or overspent money rolls over to the next month, and from which month), and the assets
          and debts you type in for net worth (a name, a type and an amount). Nothing is linked to your bank: these are exactly what you enter.
        </p>
        <H3>Calculators</H3>
        <p>
          The calculators run in your browser; what you type into them isn&apos;t sent to us. Signed in, we pre-fill them from data we already
          hold (your average spending, net worth, card balances and goals). If you press &ldquo;Save these numbers&rdquo;, we store those
          inputs for that calculator until you remove them or delete your account.
        </p>
        <H3>Card rewards (only if you set them)</H3>
        <p>
          For each of your credit cards you can pick the card from our built-in list or type its reward rates. We store that choice (the
          card name or your rates, point value and annual fee) until you remove it or delete your account. The estimates are worked out on
          our server from transactions you already gave us; nothing is sent to card issuers or anyone else, and there are no referral links.
        </p>
        <H3>SpendVault Plus (only if you subscribe)</H3>
        <p>
          If you buy SpendVault Plus, Stripe handles the payment: we never see or store your card number. We store your Stripe customer and
          subscription ids, your plan, its status, whether it&apos;s billed monthly or yearly and when it renews, and a record of the Stripe
          events we processed.
        </p>
        <H3>Shared household (only if you use it)</H3>
        <p>
          If you invite someone, we store their email address and a one-time invite link (kept as a hash) for 7 days, and email them the
          invite. Once they choose to join, the members of a household can see each other&apos;s transactions (date, merchant, category,
          amount, account) in combined views. Statements, receipts, alerts, budgets, net worth and settings are never shared. Anyone can leave
          at any time and sharing stops immediately.
        </p>
        <p>
          You can also share a savings goal with your household. Members then see that goal&apos;s name, emoji, target, target date,
          progress and contributions (amount, date and who added it), and can add contributions to it, which are stored on your goal with
          their name. They never see your saving rules, transactions or notes. When you or they leave the household, that access ends at
          once and your goals stop being shared.
        </p>
        <H3>Business mode and accountant access (only if you use it)</H3>
        <p>
          If you turn on business mode, we store that setting, your business name if you give one, whether each transaction is business,
          personal or a split (and its business percentage), any Schedule C line you choose, and your &quot;this merchant is always business&quot;
          rules. If you invite an accountant, we store their email address and a one-time invite link (kept as a hash) for 14 days, and email
          them the invite. Once they accept, they can read, but never change, the transactions you marked business or split, their receipts,
          your Schedule C summary and the business exports. They can&apos;t see personal or unmarked transactions, statements, PDF passwords or
          settings. We record when they last looked so you can see it, and you can remove their access at any time.
        </p>
        <H3>PDF passwords</H3>
        <p>
          Passwords you save so we can open locked statement PDFs, stored encrypted, as described in section 7. If you type a password just for one
          file and don&apos;t tick &ldquo;save&rdquo;, we use it only to open that file and then forget it: it is never stored in our database or logs
          (while the file waits in our processing queue the password is kept encrypted).
        </p>
        <H3>WhatsApp number (only if you link it)</H3>
        <p>
          If you link WhatsApp, we store your phone number so we can match files you send to your account, plus the messages and files you
          send to our number.
        </p>
        <H3 id="bank-connections">Bank connections (optional)</H3>
        <p>
          Some accounts can connect a bank or card account through a bank-data provider: <strong>Stripe Financial Connections</strong>{" "}
          (Stripe, Inc., USA) or <strong>Teller</strong> (Teller, Inc., USA). Which one you see depends on your bank and on what we have
          switched on. It&apos;s optional and off unless you turn it on. You sign in with your bank in the provider&apos;s window, so your bank
          password goes to the provider and your bank, never to us. Through the provider we receive your account names, type, currency and
          last 4 digits, your balances (Stripe), and your transactions (date, amount, description and any merchant or category the
          provider attaches). We store them like statement transactions, and when the same purchase also arrives from a statement or alert
          email we keep one copy. Pending transactions from a linked bank are stored and shown, marked pending, until they post (then the same
          entry is updated) or are cancelled (then it&apos;s deleted); they don&apos;t count in your totals until they post. It&apos;s read-only: we ask only for transactions and balances, never for payment or account-owner details,
          and we can&apos;t move money.
        </p>
        <UL>
          <li>
            Balances: for each linked account we store its latest balance, the time your bank calculated it, and when we last asked for a
            fresh one. We use them for your net worth, and the balance of a checking account (we keep the account type your bank reports,
            such as checking or savings) for the savings suggestion about cash that could earn interest. Investment accounts you link are kept for their balance only (we don&apos;t import their
            trades). We ask the provider for fresh balances once a week, and when you press &ldquo;Refresh balances&rdquo; (at most once
            every 6 hours per account).
          </li>
          <li>
            Teller gives us an access token for the connection; with Stripe we keep the ids of the accounts you linked. We encrypt either
            with AES-256-GCM before storing it and never show or log it. For Stripe we also create a Stripe customer record for your account
            (no card or payment details), which Stripe needs to tie the connection to you.
          </li>
          <li>
            Disconnect at any time in Setup. That asks the provider to end our access (with Stripe: stop the daily transaction updates and
            disconnect each account) and deletes our copy of the token. Deleting your SpendVault account does the same. Transactions already
            imported stay unless you delete them or your account.
          </li>
          <li>We never sell bank data, share it with advertisers or use it for lending decisions.</li>
        </UL>
        <H3>Technical data</H3>
        <p>
          Standard server logs (IP address, browser type, timestamps, request paths) used for security and debugging. Our logs record ids and
          counts only: never amounts, merchants, statement text or passwords.
        </p>
      </Section>

      <Section id="not-collect" title="3. What we never collect">
        <UL>
          <li>Online or net banking, card or UPI login credentials, OTPs or PINs (with a bank connection, those go to Stripe or Teller and your bank, not us).</li>
          <li>Full card numbers (we keep only the last 4 digits printed on the statement).</li>
          <li>The rest of your inbox. Gmail forwards only emails that match the filter you create, and you can delete the filter at any time.</li>
          <li>
            Contacts, location or device data from your phone, or any photo other than the receipts you choose to take, upload or share. (The
            place for a weather rule is only what you choose to enter.)
          </li>
        </UL>
      </Section>

      <Section id="use" title="4. How we use it">
        <UL>
          <li>To read your statements and show your dashboard, transactions, alerts and savings suggestions.</li>
          <li>
            To read your receipts, match each one to the card or bank transaction that paid for it, and show what you bought (including splitting
            a purchase across item categories in your spending breakdown).
          </li>
          <li>
            To send you emails you&apos;ve asked for: spending alerts and reminders (card payments due, return windows closing, missing
            refunds; you can turn these off), the weekly or monthly summary (which includes your spending totals, top categories, new
            subscriptions and upcoming card payments; turn it off in Settings), the weekly PennyVault nudge if you turn it on (what
            your saving rules add up to that week; every email has a link to turn it off), friend-challenge, friend-streak and
            accountability-partner invites you ask us to send, the short partner updates described above (to your partner, never with
            amounts), password resets and service notices.
          </li>
          <li>
            To send PennyVault browser notifications if you turn them on (the weekly saving-rules total and a no-spend streak reminder).
          </li>
          <li>To answer questions you ask Ask SpendVault, using only your own data, never a household partner&apos;s or anyone else&apos;s.</li>
          <li>To keep the service secure, prevent abuse and fix problems.</li>
          <li>Your category corrections teach the app how to categorise your own future transactions. They aren&apos;t shared with other users.</li>
        </UL>
        <p>
          We don&apos;t sell or rent your data, share it with advertisers, or build profiles for anyone else. Offers are matched inside
          SpendVault; partners only learn about you if you click through and sign up.
        </p>
      </Section>

      <Section id="partner-offers" title="5. Partner offers">
        <p>
          SpendVault may show you offers from partners, such as internet, mobile or energy plans, based on your spending. If you sign up
          through one of those links, we may earn a commission.
        </p>
        <UL>
          <li>
            Matching happens inside SpendVault: we compare the bills we find in your statements with a list of plans we keep ourselves.
            Nothing about you is sent to a partner to do this.
          </li>
          <li>
            Partners learn nothing about you unless you click an offer and sign up with them. A click opens the partner&apos;s page with no
            referrer and only a random click ID, which lets the partner tell us a sign-up happened. No amounts, merchants, ZIP code, name or
            email are in the link.
          </li>
          <li>
            We keep a count of clicks (the click ID, which offer, which account and when) and the offers you dismissed. If you add a ZIP code,
            we use it only to choose regional plans and never send it to partners.
          </li>
          <li>Offers are labelled as sponsored and ranked by how much you&apos;d save, never by what we earn.</li>
          <li>You can turn offers off at any time in Settings.</li>
          <li>
            Savings account offers are the same list for everyone, ranked by APY only. Showing them uses none of your data, and we don&apos;t
            track which ones you open. If you open an account through a partner link, the bank or partner may pay us a fee.
          </li>
          <li>Partners never receive your statements or transactions.</li>
          <li>We never sell your data.</li>
        </UL>
      </Section>

      <Section id="processors" title="6. Who processes it for us">
        <p>We use a small number of service providers, each only for the job listed:</p>
        <UL>
          <li>
            <strong>Hetzner Online GmbH</strong> (Germany): hosts our servers and database, where your account, transactions and encrypted
            documents are stored.
          </li>
          <li>
            <strong>Cloudflare, Inc.</strong> (USA): serves the website, receives forwarded emails for your SpendVault address, and stores
            encrypted backups.
          </li>
          <li>
            <strong>Anthropic, PBC</strong> (USA): when AI extraction is enabled, statement pages that our built-in parsers can&apos;t read,
            descriptions we can&apos;t categorise, and your receipts (photos, PDFs and receipt emails) are sent to Anthropic&apos;s API to
            extract transactions and receipt details. When you use Ask SpendVault, your question (and the last few messages of that
            conversation) plus the results of the fixed queries needed to answer it, drawn only from your own data (for example totals,
            merchants, dates, amounts and receipt items), are sent to Anthropic to write the answer. When you use the PennyVault habit
            coach, your question plus your own saving rules, streak, goals and rule-hit totals (no transactions or merchants) are sent the
            same way. Anthropic processes this data under commercial terms that don&apos;t allow it to train
            models on our API data.
          </li>
          <li>
            <strong>Stripe, Inc.</strong> (USA): only if you buy SpendVault Plus or connect a bank through Stripe Financial Connections.
            For Plus, Stripe takes the payment and manages the subscription; it receives your email address and your payment details
            directly from you. For a bank connection, Stripe handles your bank sign-in and sends us your accounts, balances and
            transactions, read-only.
          </li>
          <li>
            <strong>Teller, Inc.</strong> (USA): only if you connect a bank. Teller handles your bank sign-in and sends us your accounts
            and transactions, read-only.
          </li>
          <li>
            <strong>Meta Platforms, Inc.</strong> (WhatsApp Business Platform): only if you link WhatsApp. Messages and files you send to our
            WhatsApp number pass through Meta.
          </li>
          <li>
            <strong>US National Weather Service</strong> (NOAA, USA): only if you set up a weather rule. It receives the rounded location
            (about 1 km) of the place you chose, with no information about you, and returns public weather observations.
          </li>
          <li>
            <strong>Resend, Inc.</strong> (USA): sends our emails (alerts, reminders, summaries and password resets).{" "}
            <strong>Amazon Web Services, Inc.</strong> (USA, Amazon SES) delivers them instead if Resend is unavailable or busy.
          </li>
        </UL>
        <p>
          Our providers are in the USA and Germany. For users in India: some of these providers process data outside India. We transfer data
          only to countries not restricted by the Government of India under the DPDP Act, and we require providers to protect it.
        </p>
        <p>We may also disclose data if the law requires it, or to protect the rights and safety of our users or of 3PandaLabs.</p>
      </Section>

      <Section id="security" title="7. How it's protected">
        <UL>
          <li>All traffic uses HTTPS.</li>
          <li>
            PDF passwords, bank connection tokens and stored original documents, including receipt images, are encrypted with AES-256-GCM
            before they&apos;re written to disk.
          </li>
          <li>
            Every request is checked against your account. Nobody else&apos;s account can reach your data, except household members you chose
            to share transactions with and an accountant you gave read-only access to your business-marked records.
          </li>
          <li>Access to production systems is limited to the 3PandaLabs team and protected by multi-factor access controls.</li>
        </UL>
        <p>No system is perfectly secure. If a breach affects your data, we&apos;ll notify you and the authorities as the law requires.</p>
      </Section>

      <Section id="retention" title="8. How long we keep it">
        <UL>
          <li>
            <strong>Original files, emails and receipt images:</strong> deleted once they&apos;ve been read successfully, unless you turn off
            &ldquo;Delete original files after reading&rdquo;. Files we can&apos;t read yet (for example, waiting for a password, or a receipt
            waiting to be read or for you to type its total) are kept until they&apos;re read or you delete them. A receipt whose details you
            typed in keeps its image until you delete the receipt.
          </li>
          <li>
            <strong>Transactions, accounts, alerts and receipt details:</strong> kept while your account is open, so you can see trends over
            time.
          </li>
          <li>
            <strong>Everything:</strong> deleted as soon as you delete your account (linked bank connections are cancelled with the provider
            first), except encrypted backups, which roll off within 30 days.
          </li>
          <li>Server logs are kept for up to 30 days.</li>
        </UL>
      </Section>

      <Section id="us-rights" title="9. Your rights in the US">
        <p>
          If you live in California, the California Consumer Privacy Act as amended by the California Privacy Rights Act (CCPA/CPRA) gives you
          privacy rights over your personal information. Several other states have similar laws, including Virginia, Colorado, Connecticut,
          Utah, Texas and Oregon. We offer the same rights to every SpendVault user in the US, whichever state you live in:
        </p>
        <UL>
          <li>
            <strong>Right to know.</strong> You can ask what personal information we hold about you, where it came from, why we use it and who
            we share it with. Sections 2 to 6 of this policy describe all of it, and the export in <A href="/settings">Settings</A> gives you a
            copy of your data.
          </li>
          <li>
            <strong>Right to delete.</strong> You can delete your account and all its data from <A href="/settings">Settings</A> (see{" "}
            <A href="/delete-account">how to delete your account</A>), or ask us to delete it.
          </li>
          <li>
            <strong>Right to correct.</strong> You can fix most of your data yourself in the app (categories, receipt details, notes, your
            name and settings), or ask us to correct anything else.
          </li>
          <li>
            <strong>Right to opt out of sale or sharing.</strong> We don&apos;t sell your personal information, and we don&apos;t share it for
            cross-context behavioral advertising (ads targeted at you based on what you do on other websites and apps). Partner offers are
            matched inside SpendVault, and we don&apos;t share your data with advertisers or partners (see{" "}
            <A href="#partner-offers">Partner offers</A>), so there is nothing to opt out of. If that ever changes, we&apos;ll update this
            policy first and give you a way to opt out.
          </li>
        </UL>
        <H3>Banks and the GLBA</H3>
        <p>
          SpendVault is not a bank, and we can&apos;t move money or make payments from your bank or card accounts. The federal
          Gramm-Leach-Bliley Act (GLBA) covers how your bank or card issuer handles your data. We get financial data from what you forward or
          upload to us (statement emails, alerts, files and receipts) and, only if you link an account, read-only transactions and balances
          from Stripe or Teller (see <A href="#bank-connections">Bank connections</A>).
        </p>
        <H3>How to use these rights</H3>
        <UL>
          <li>
            In the app: use the export and delete-account features in <A href="/settings">Settings</A>.
          </li>
          <li>
            By email: write to <Mail to={PRIVACY_EMAIL} /> from the email address on your account (so we can tell the request is from you) and say what you need.
          </li>
        </UL>
        <p>
          We respond within 45 days. We won&apos;t treat you differently for using any of these rights: you won&apos;t get a different price,
          a worse service or fewer features.
        </p>
      </Section>

      <Section id="rights" title="10. Your rights in India (DPDP Act)">
        <p>
          This section is for users in India (accounts using Indian rupees).
        </p>
        <p>
          <strong>Consent and purpose.</strong> You give consent when you create an account and each time you send us a statement, alert, receipt
          or file. We use that data only to run SpendVault for you: read your transactions, categorise them and show your dashboard, alerts,
          budgets and reminders (section 4). We don&apos;t sell it, we don&apos;t use it for advertising, and we don&apos;t share it with anyone
          except the service providers in section 6, who process it only for us. Bank linking, partner deals and savings offers are not offered in
          India, so none of your data goes to those partners.
        </p>
        <p>
          The Digital Personal Data Protection Act, 2023 gives you the right
          to access a summary of your personal data, to correct and complete it, to have it erased, to nominate someone to exercise your rights
          if you die or become incapacitated, and to grievance redressal. You can withdraw consent at any time by deleting your account; this
          doesn&apos;t affect processing that happened before.
        </p>
        <p>You can:</p>
        <UL>
          <li>
            <strong>Export</strong> your transactions and receipt line items as CSV files, or every transaction, account, alert and receipt
            (with its line items) as a JSON file, from <A href="/settings">Settings</A>.
          </li>
          <li>
            <strong>Correct</strong> any transaction&apos;s or receipt item&apos;s category, fix a receipt&apos;s details or its match, and delete
            any document or receipt.
          </li>
          <li>
            <strong>Delete</strong> your account and all its data from <A href="/settings">Settings</A>, or see{" "}
            <A href="/delete-account">how to delete your account</A>.
          </li>
          <li>
            <strong>Stop</strong> new data at any time by removing your Gmail filter or unlinking WhatsApp.
          </li>
        </UL>
        <p>
          <strong>Grievances.</strong> For access, correction, erasure, nomination or any complaint, email our Grievance Officer at{" "}
          <Mail to={PRIVACY_EMAIL} />. We answer within 30 days. If you&apos;re not satisfied, you can complain to the Data Protection Board of India.
        </p>
      </Section>

      <Section id="children" title="11. Children">
        <p>SpendVault is for people 18 and older. We don&apos;t knowingly collect data from children; if you believe a child has signed up, email us and we&apos;ll delete the account.</p>
      </Section>

      <Section id="changes" title="12. Changes">
        <p>
          If we change this policy in a way that matters, we&apos;ll email you before it takes effect. The date at the top shows the latest
          version.
        </p>
      </Section>

      <Section id="contact" title="13. Contact and grievances">
        <p>
          3PandaLabs LLC, New Jersey, USA. Email <Mail to={PRIVACY_EMAIL} /> for privacy questions, data requests and grievances (our Grievance Officer reads this
          mailbox). This policy is governed by the laws of the State of New Jersey, USA, without affecting any rights you have under the laws of
          the country where you live.
        </p>
      </Section>
    </LegalPage>
  );
}
