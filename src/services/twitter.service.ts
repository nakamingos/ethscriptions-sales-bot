import { Injectable } from '@nestjs/common';
import { Scraper } from '@mbcse/agent-twitter-client';

import { NotificationMessage } from '@/models/notification';
import { DataService } from '@/services/data.service';
import { formatSaleDate } from '@/services/util.service';

import dotenv from 'dotenv';
dotenv.config();

import * as fs from 'fs';
import * as path from 'path';

class BufferPostingLimitError extends Error {}
class MingoMartPreviewUnavailableError extends Error {}

/**
 * Service for interacting with Twitter to send tweets and manage authentication
 */
@Injectable()
export class TwitterService {
  private static fetchPatched = false;
  
  /** Twitter scraper instance for API interactions */
  private scraper: Scraper;
  private activeAccount?: string;
  private sendQueue: Promise<void> = Promise.resolve();
  private readonly backfillQueues = new Map<string, { queue: Promise<void>; nextPostNotBefore: number }>();
  
  constructor(private readonly dataSvc: DataService) {
    this.patchGlobalFetch();
    this.scraper = new Scraper();
  }

  private patchGlobalFetch(): void {
    if (TwitterService.fetchPatched) {
      return;
    }

    const originalFetch = globalThis.fetch?.bind(globalThis);
    if (!originalFetch) {
      return;
    }

    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url = this.getRequestUrl(input);
      const headers = new Headers(
        init?.headers ??
          (input instanceof Request ? input.headers : undefined),
      );

      if (this.isTwitterRequest(url)) {
        this.applyTwitterHeaders(headers);
        if (process.env.TWITTER_MINGOMART_LINK_PREVIEW === '1' &&
            new URL(url).pathname.endsWith('/CreateTweet') &&
            typeof init?.body === 'string') {
          // The client disables cards by default. Let X generate one from the item URL.
          const payload = JSON.parse(init.body);
          if (payload.variables?.card_uri === 'tombstone://card') {
            delete payload.variables.card_uri;
            init = { ...init, body: JSON.stringify(payload) };
          }
        }
      }

      return originalFetch(input, { ...init, headers });
    }) as typeof fetch;

    TwitterService.fetchPatched = true;
  }

  private getRequestUrl(input: string | URL | Request): string {
    if (typeof input === 'string') {
      return input;
    }

    if (input instanceof URL) {
      return input.toString();
    }

    return input.url;
  }

  private isTwitterRequest(url: string): boolean {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return (
        hostname === 'x.com' ||
        hostname.endsWith('.x.com') ||
        hostname === 'twitter.com' ||
        hostname.endsWith('.twitter.com') ||
        hostname === 'api.twitter.com' ||
        hostname === 'upload.twitter.com'
      );
    } catch {
      return false;
    }
  }

  private applyTwitterHeaders(headers: Headers): void {
    if (!headers.has('user-agent')) {
      headers.set(
        'user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      );
    }

    if (!headers.has('accept')) {
      headers.set('accept', '*/*');
    }

    if (!headers.has('accept-language')) {
      headers.set('accept-language', 'en-US,en;q=0.9');
    }

    if (!headers.has('origin')) {
      headers.set('origin', 'https://x.com');
    }

    if (!headers.has('referer')) {
      headers.set('referer', 'https://x.com/');
    }

    if (!headers.has('sec-ch-ua')) {
      headers.set(
        'sec-ch-ua',
        '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      );
    }

    if (!headers.has('sec-ch-ua-mobile')) {
      headers.set('sec-ch-ua-mobile', '?0');
    }

    if (!headers.has('sec-ch-ua-platform')) {
      headers.set('sec-ch-ua-platform', '"Windows"');
    }

    if (!headers.has('sec-fetch-dest')) {
      headers.set('sec-fetch-dest', 'empty');
    }

    if (!headers.has('sec-fetch-mode')) {
      headers.set('sec-fetch-mode', 'cors');
    }

    if (!headers.has('sec-fetch-site')) {
      headers.set('sec-fetch-site', 'same-site');
    }
  }

  /**
   * Initializes Twitter service for a specific account by loading cookies or performing fresh login
   * @param twitterAccount The account to initialize
   */
  private async initializeForAccount(twitterAccount: string): Promise<void> {
    const accountCookiesPath = path.join(process.cwd(), `${twitterAccount}-cookies.json`);
    
    try {
      if (this.activeAccount !== twitterAccount) {
        this.scraper = new Scraper();
        this.activeAccount = twitterAccount;
      }

      if (await this.loadCookiesFromEnv(twitterAccount)) {
        await this.saveCookies(accountCookiesPath);
        return;
      }

      if (await this.loadCookies(accountCookiesPath)) {
        return;
      }

      console.log(`Performing fresh login for ${twitterAccount}...`);
      await this.scraper.login(
        process.env[`${twitterAccount}_USERNAME`],
        process.env[`${twitterAccount}_PASSWORD`],
        process.env[`${twitterAccount}_EMAIL`],
        process.env[`${twitterAccount}_TWO_FACTOR_SECRET`]
      );

      // Save the new cookies for the specific account
      await this.saveCookies(accountCookiesPath);
      console.log(`Successfully logged into ${twitterAccount}`);
    } catch (error) {
      console.error(`Failed to initialize Twitter service for ${twitterAccount}:`, error);
      throw this.normalizeInitializationError(twitterAccount, error);
    }
  }

  /**
   * Loads saved cookies from file and sets them in the scraper
   * @param accountCookiesPath Path to account-specific cookies file
   * @returns True if cookies were successfully loaded, false otherwise
   */
  private async loadCookies(accountCookiesPath: string): Promise<boolean> {
    try {
      if (fs.existsSync(accountCookiesPath)) {
        const cookiesJson = fs.readFileSync(accountCookiesPath, 'utf8');
        return await this.trySetCookies(JSON.parse(cookiesJson));
      }
    } catch (error) {
      console.error('Error loading cookies:', error);
      return false;
    }
    return false;
  }

  private async loadCookiesFromEnv(twitterAccount: string): Promise<boolean> {
    const keys = [
      `${twitterAccount}_COOKIES_BASE64`,
      `${twitterAccount}_COOKIES_JSON`,
      'TWITTER_COOKIES_BASE64',
      'TWITTER_COOKIES_JSON',
    ];

    for (const key of keys) {
      const value = process.env[key];
      if (!value) {
        continue;
      }

      try {
        const decoded =
          key.endsWith('_BASE64')
            ? Buffer.from(value, 'base64').toString('utf8')
            : value;
        const parsed = JSON.parse(decoded);
        const loaded = await this.trySetCookies(parsed);
        if (loaded) {
          console.log(`Loaded Twitter cookies from ${key}`);
          return true;
        }
      } catch (error) {
        console.error(`Error loading cookies from ${key}:`, error);
      }
    }

    return false;
  }

  private async trySetCookies(cookiesArray: any[]): Promise<boolean> {
    if (!Array.isArray(cookiesArray) || !cookiesArray.length) {
      return false;
    }

    await this.scraper.setCookies([]);

    const auth = (this.scraper as any).auth;
    const jar = auth?.cookieJar?.();
    if (!jar) {
      return false;
    }

    for (const cookie of cookiesArray) {
      for (const variant of this.getCookieVariants(cookie)) {
        await jar.setCookie(variant.cookie, variant.url, { ignoreError: true });
      }
    }

    const loggedIn = await this.scraper.isLoggedIn();
    if (!loggedIn) {
      return false;
    }

    try {
      const profile = await this.scraper.me();
      if (profile?.username) {
        console.log(`Authenticated Twitter session for @${profile.username}`);
      }
    } catch {
      // Ignore profile lookup errors after successful auth verification
    }

    return true;
  }

  private getCookieVariants(cookie: any): Array<{ cookie: string; url: string }> {
    const domains = this.getCookieDomains(cookie.domain);
    const variants: Array<{ cookie: string; url: string }> = [];

    for (const domain of domains) {
      const formattedCookie = this.formatCookie({
        ...cookie,
        domain,
      });

      if (!formattedCookie) {
        continue;
      }

      variants.push({
        cookie: formattedCookie,
        url: domain.includes('x.com') ? 'https://x.com' : 'https://twitter.com',
      });
    }

    return variants;
  }

  private getCookieDomains(domain: unknown): string[] {
    if (typeof domain !== 'string' || !domain.length) {
      return ['.x.com', '.twitter.com'];
    }

    const normalized = domain.replace(/^\./, '').toLowerCase();

    if (normalized === 'x.com') {
      return ['.x.com', '.twitter.com'];
    }

    if (normalized === 'twitter.com') {
      return ['.twitter.com', '.x.com'];
    }

    return [domain];
  }

  private formatCookie(cookie: any): string | null {
    const key = cookie.key || cookie.name;
    const value = cookie.value;

    if (!key || typeof value !== 'string') {
      return null;
    }

    const parts = [`${key}=${value}`];

    if (cookie.domain) {
      parts.push(`Domain=${cookie.domain}`);
    }

    parts.push(`Path=${cookie.path || '/'}`);

    if (cookie.secure) {
      parts.push('Secure');
    }

    if (cookie.httpOnly) {
      parts.push('HttpOnly');
    }

    const expires = this.getCookieExpiry(cookie);
    if (expires) {
      parts.push(`Expires=${expires}`);
    }

    const sameSite = this.normalizeSameSite(cookie.sameSite);
    if (sameSite) {
      parts.push(`SameSite=${sameSite}`);
    }

    return parts.join('; ');
  }

  private getCookieExpiry(cookie: any): string | null {
    if (cookie.session) {
      return null;
    }

    if (cookie.expires) {
      return new Date(cookie.expires).toUTCString();
    }

    if (cookie.expirationDate) {
      return new Date(cookie.expirationDate * 1000).toUTCString();
    }

    return null;
  }

  private normalizeSameSite(value: unknown): string | null {
    if (typeof value !== 'string' || !value.length) {
      return null;
    }

    switch (value.toLowerCase()) {
      case 'no_restriction':
      case 'none':
        return 'None';
      case 'lax':
        return 'Lax';
      case 'strict':
        return 'Strict';
      default:
        return null;
    }
  }

  private normalizeInitializationError(
    twitterAccount: string,
    error: unknown,
  ): Error {
    const message = this.stringifyError(error);

    if (/cloudflare|cf-ray|you have been blocked/i.test(message)) {
      return new Error(
        `Cloudflare blocked the automated Twitter login flow for ${twitterAccount}. Refresh ${twitterAccount}-cookies.json from a real browser session or provide ${twitterAccount}_COOKIES_BASE64 / ${twitterAccount}_COOKIES_JSON.`,
      );
    }

    return error instanceof Error ? error : new Error(message);
  }

  private stringifyError(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }

    if (typeof error === 'string') {
      return error;
    }

    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }

  private buildTweetText(data: NotificationMessage): string {
    const { title, message, link } = data;
    // Replay posts already contain formatted sale text, so apply the date rule at send time too.
    const today = ` on ${formatSaleDate(Date.now())}`;
    const body = message.split('\n').map(line =>
      line.startsWith('For: ') && line.endsWith(today) ? line.slice(0, -today.length) : line,
    ).join('\n');
    return `${title}\n\n${body}\n\n${link}`;
  }

  private getMediaType(filename: string): string {
    const extension = path.extname(filename).replace('.', '').toLowerCase();
    return `image/${extension || 'png'}`;
  }

  private async assertSuccessfulTweetResponse(response: Response): Promise<void> {
    if (!response.ok) throw new Error(`X rejected the post (HTTP ${response.status})`);
    const { data, errors } = await response.json();
    const result = (data?.create_tweet ?? data?.notetweet_create)?.tweet_results?.result;
    const id = result?.rest_id ?? result?.tweet?.rest_id;
    if (!id) {
      const codes = Array.isArray(errors) ? errors.map(error => error.code).filter(Number.isInteger) : [];
      throw new Error(`X did not confirm a post ID${codes.length ? ` (error codes: ${codes.join(', ')})` : ''}`);
    }
    console.log(`X confirmed post ${id}`);
  }

  private isAccountDisabled(twitterAccount: string): boolean {
    const disabledAccounts = (process.env.DISABLED_TWITTER_ACCOUNTS || '')
      .split(',')
      .map((account) => account.trim())
      .filter(Boolean);

    return disabledAccounts.includes(twitterAccount);
  }

  private readDelay(value: string | undefined, defaultMs: number): number {
    const delay = Number(value);
    return value?.trim() && Number.isSafeInteger(delay) && delay >= 0 && delay <= 1_073_741_823
      ? delay
      : defaultMs;
  }

  private getQueuedDelayMs(account: string): number {
    const interval = this.readDelay(
      process.env[`${account}_POST_INTERVAL_MS`],
      this.readDelay(process.env.POST_INTERVAL_MS, 45 * 60_000),
    );
    const jitter = Math.min(interval, this.readDelay(
      process.env[`${account}_POST_INTERVAL_JITTER_MS`],
      this.readDelay(process.env.POST_INTERVAL_JITTER_MS, interval / 3),
    ));
    if (!interval && !jitter) {
      return 0;
    }

    const spread = jitter ? Math.floor(Math.random() * ((jitter * 2) + 1)) - jitter : 0;
    return Math.max(0, interval + spread);
  }

  private async waitForPostWindow(account: string, nextPostNotBefore: number): Promise<void> {
    const waitMs = nextPostNotBefore - Date.now();
    if (waitMs <= 0) {
      return;
    }

    console.log(`Waiting ${waitMs}ms before next backfill post for ${account}...`);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  private enqueueBackfill(
    account: string,
    task: () => Promise<boolean>,
    requirePreview?: () => Promise<boolean>,
  ): Promise<void> {
    const pacing = this.backfillQueues.get(account) ?? { queue: Promise.resolve(), nextPostNotBefore: 0 };
    this.backfillQueues.set(account, pacing);

    const queuedTask = pacing.queue.then(async () => {
      if (process.env.BACKFILL_IMMEDIATE_ON_RESTART !== '1') {
        pacing.nextPostNotBefore ||= Date.now() + this.getQueuedDelayMs(account);
      }
      try {
        for (;;) {
          await this.waitForPostWindow(account, pacing.nextPostNotBefore);
          try {
            if (requirePreview && !await requirePreview()) {
              throw new MingoMartPreviewUnavailableError('Mingo Mart X preview is unavailable');
            }
            await this.enqueueSend(task);
            return;
          } catch (error) {
            if (!(error instanceof BufferPostingLimitError || error instanceof MingoMartPreviewUnavailableError)) throw error;

            const retryDelayMs = Math.max(15 * 60_000, this.getQueuedDelayMs(account));
            const reason = error instanceof BufferPostingLimitError ? "Buffer's 24-hour posting limit was reached" : error.message;
            console.warn(`${reason} for ${account}. Retrying the same backfill post in ${retryDelayMs}ms.`);
            pacing.nextPostNotBefore = Date.now() + retryDelayMs;
          }
        }
      } finally {
        pacing.nextPostNotBefore = Date.now() + this.getQueuedDelayMs(account);
      }
    });

    pacing.queue = queuedTask.catch(() => undefined);
    return queuedTask;
  }

  private enqueueSend(task: () => Promise<boolean>): Promise<void> {
    const queuedTask = this.sendQueue.then(async () => { await task(); });
    this.sendQueue = queuedTask.catch(() => undefined);
    return queuedTask;
  }

  private async uploadMingoMartPreview(apiKey: string, filename: string, bytes: Buffer): Promise<string> {
    const organizationId = process.env.BUFFER_ORGANIZATION_ID;
    if (!organizationId) throw new Error('Buffer preview uploads require BUFFER_ORGANIZATION_ID');
    if (!bytes.byteLength || bytes.byteLength > 10 * 1024 * 1024) {
      throw new Error('The preview PNG size is outside Buffer’s upload limits');
    }

    const upload = await fetch('https://uploads.buffer.com/uploads', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/offset+octet-stream',
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(bytes.byteLength),
        'Upload-Metadata': `filename ${Buffer.from(filename).toString('base64')},organizationId ${Buffer.from(organizationId).toString('base64')}`,
      },
      body: new Uint8Array(bytes),
      redirect: 'error',
      signal: AbortSignal.timeout(25_000),
    });
    if (!upload.ok) throw new Error(`Buffer preview upload failed (HTTP ${upload.status})`);
    const asset = await upload.json();
    if (!asset.id || asset.status !== 'ready') throw new Error('Buffer did not return a ready image asset');
    return asset.id;
  }

  private async sendThroughBuffer(channelId: string, notification: NotificationMessage): Promise<void> {
    const apiKey = process.env.BUFFER_API_KEY;
    if (!apiKey) throw new Error('The Buffer channel requires BUFFER_API_KEY');

    let assets: Array<{ image: { id: string } }> = [];
    if (process.env.BUFFER_ATTACH_MINGOMART_PREVIEW === '1' && notification.imageBuffer) {
      try {
        assets = [{ image: { id: await this.uploadMingoMartPreview(apiKey, notification.filename, notification.imageBuffer) } }];
      } catch (error) {
        console.warn('Posting the MingoMart link without an image:', this.stringifyError(error));
      }
    }

    const response = await fetch('https://api.buffer.com', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        query: `mutation CreatePost($input: CreatePostInput!) {
          createPost(input: $input) {
            ... on PostActionSuccess { post { id status } }
            ... on MutationError { message }
          }
        }`,
        variables: {
          input: { channelId, text: this.buildTweetText(notification), schedulingType: 'automatic', mode: 'shareNow', assets },
        },
      }),
    });
    if (!response.ok) throw new Error(`Buffer request failed (HTTP ${response.status})`);
    const { data, errors } = await response.json();
    const result = data?.createPost;
    if (!result?.post?.id || result.post.status === 'error') {
      const message = result?.message ?? errors?.[0]?.message ?? 'unknown error';
      if (!result?.post?.id && /maximum number of posts Buffer allows.*within 24 hours/i.test(message)) {
        throw new BufferPostingLimitError(message);
      }
      if (/A post with the same content is already scheduled or was sent/i.test(message) &&
          await this.confirmSentBufferPost(apiKey, channelId, this.buildTweetText(notification))) return;
      throw new Error(`Buffer did not accept the post: ${message}`);
    }
    console.log(`Buffer accepted post ${result.post.id} (status: ${result.post.status})`);
  }

  private async confirmSentBufferPost(apiKey: string, channelId: string, text: string): Promise<boolean> {
    if (!process.env.BUFFER_ORGANIZATION_ID) return false;
    const response = await fetch('https://api.buffer.com', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        query: `query ConfirmSentPost($input: PostsInput!) {
          posts(first: 100, input: $input) { edges { node { id text sentAt } } }
        }`,
        variables: { input: {
          organizationId: process.env.BUFFER_ORGANIZATION_ID,
          sort: [{ field: 'createdAt', direction: 'desc' }],
          filter: { status: ['sent'], channelIds: [channelId], startDate: new Date(Date.now() - 86_400_000).toISOString() },
        } },
      }),
    });
    if (!response.ok) return false;
    const { data, errors } = await response.json();
    if (errors?.length) return false;
    const match = data?.posts?.edges?.find(({ node }) =>
      node.text === text && Date.parse(node.sentAt) >= Date.now() - 86_400_000);
    if (!match) return false;
    console.log(`Buffer confirmed previously sent post ${match.node.id}`);
    return true;
  }

  private async sendTweetNow(
    data: NotificationMessage,
    twitterAccount: string,
  ): Promise<boolean> {
    if (this.isAccountDisabled(twitterAccount)) {
      console.log(`Twitter posting disabled for ${twitterAccount}, skipping post.`);
      return false;
    }

    // Skip Twitter if it's disabled (TWITTER_ENABLED=0)
    if (!Number(process.env.TWITTER_ENABLED)) {
      console.log("Twitter is disabled (TWITTER_ENABLED=0), skipping tweet and saving image locally instead.");
      return false;  // Skip the Twitter posting logic
    }

    try {
      const tweetText = this.buildTweetText(data);
      const bufferChannelId = process.env[`${twitterAccount}_BUFFER_CHANNEL_ID`];
      if (bufferChannelId) {
        await this.sendThroughBuffer(bufferChannelId, data);
        return true;
      }

      // If Twitter is enabled, proceed with the tweet logic
      await this.initializeForAccount(twitterAccount);

      const accountCookiesPath = path.join(process.cwd(), `${twitterAccount}-cookies.json`);
      const { imageBuffer, filename } = data;

      try {
        const response = await this.scraper.sendTweet(
          tweetText,
          undefined,
          imageBuffer?.length
            ? [{ data: imageBuffer, mediaType: this.getMediaType(filename) }]
            : undefined,
        );
        await this.assertSuccessfulTweetResponse(response);
      } catch (error) {
        if (imageBuffer?.length && Number(process.env.TWITTER_TEXT_ONLY_FALLBACK)) {
          console.warn('Tweet with media failed, retrying without media:', this.stringifyError(error));
          const response = await this.scraper.sendTweet(tweetText);
          await this.assertSuccessfulTweetResponse(response);
        } else {
          throw error;
        }
      }

      await this.saveCookies(accountCookiesPath);
      return true;
    } catch (error) {
      console.error('Failed to send tweet:', error);
      throw error;
    }
  }

  /**
   * Saves current session cookies to file for a specific account
   * Only saves if essential authentication cookies are present
   * @param accountCookiesPath Path to account-specific cookies file
   */
  private async saveCookies(accountCookiesPath: string): Promise<void> {
    try {
      const cookies = await this.scraper.getCookies();
      fs.writeFileSync(accountCookiesPath, JSON.stringify(cookies, null, 2));
      console.log('Successfully saved session cookies');
    } catch (error) {
      console.error('Error saving cookies:', error);
    }
  }

  /**
   * Sends a tweet with optional image attachment from a specific Twitter account
   * If TWITTER_ENABLED is 0, skips the posting and focuses on image saving
   * @param data The tweet content and data
   * @param twitterAccount The Twitter account to send the tweet from
   * @param options Pacing options for queued historical backfills
   * @throws Error if tweet fails to send
   */
  async sendTweet(
    data: NotificationMessage,
    twitterAccount: string,
    options?: { paced?: boolean; requireMingoMartPreview?: boolean },
  ): Promise<void> {
    const task = () => this.sendTweetNow(data, twitterAccount);
    if (!Number(process.env.TWITTER_ENABLED) || this.isAccountDisabled(twitterAccount)) {
      if (options?.requireMingoMartPreview) throw new Error(`Posting is disabled for ${twitterAccount}`);
      await task();
      return;
    }

    if (options?.requireMingoMartPreview) {
      await this.enqueueBackfill(twitterAccount, task, () => this.dataSvc.warmMingoMartPreview(data.link));
      return;
    }
    if (process.env.TWITTER_MINGOMART_LINK_PREVIEW === '1' && !data.imageBuffer) {
      await this.dataSvc.warmMingoMartPreview(data.link);
    }
    await (options?.paced ? this.enqueueBackfill(twitterAccount, task) : this.enqueueSend(task));
  }
}
