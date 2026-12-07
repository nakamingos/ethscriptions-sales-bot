import { Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { Signer, Verifier } from 'bip322-js';

const ORD_API = 'https://ord.net/api/v1';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAINNET_COMPRESSED_WIF = /^[KL][1-9A-HJ-NP-Za-km-z]{51}$/;
const TOKEN = /^[\x21-\x7e]{1,4096}$/;
const EXPIRY_MARGIN_MS = 30_000;

interface Wallet {
  address: string;
  wif: string;
}

interface WalletChallenge {
  role: 'ordinals' | 'payment';
  address: string;
  challengeId: string;
  message: string;
}

@Injectable()
export class OrdSessionService {
  private session?: { token: string; expiresAt: number };
  private pendingLogin?: Promise<string>;

  async getToken(rejectedToken?: string): Promise<string> {
    const tokenFile = process.env.ORD_SESSION_TOKEN_FILE;
    const manual = (tokenFile ? await readFile(tokenFile, 'utf8') : process.env.ORD_SESSION_TOKEN)?.trim();
    if (manual) {
      if (!TOKEN.test(manual)) throw new Error('Invalid ORD.NET bearer token format');
      if (manual === rejectedToken) throw new Error('ORD.NET rejected the manual token; replace it with a fresh session');
      return manual;
    }

    if (rejectedToken && this.session?.token === rejectedToken) this.session = undefined;
    if (this.session && this.session.expiresAt > Date.now() + EXPIRY_MARGIN_MS) return this.session.token;
    if (!this.pendingLogin) {
      this.pendingLogin = this.authenticate().finally(() => { this.pendingLogin = undefined; });
    }
    return this.pendingLogin;
  }

  private async authenticate(): Promise<string> {
    const ordinals = this.wallet('ORD_ORDINALS_ADDRESS', process.env.ORD_ORDINALS_WIF);
    const payment = this.wallet('ORD_PAYMENT_ADDRESS', process.env.ORD_PAYMENT_WIF || ordinals.wif);
    const wallets = { ordinals, payment };

    const challenge = await this.post('/auth/challenge', {
      ordinalsAddress: ordinals.address,
      paymentAddress: payment.address,
    });
    if (!UUID.test(challenge?.authRequestId) || !Array.isArray(challenge.challenges) ||
        challenge.challenges.length < 1 || challenge.challenges.length > 2) {
      throw new Error('ORD.NET returned an invalid login challenge');
    }

    const challengeIds = new Set<string>();
    const signedAddresses = new Set<string>();
    const verifications = challenge.challenges.map((entry: WalletChallenge) => {
      const wallet = entry?.role === 'ordinals' || entry?.role === 'payment'
        ? wallets[entry.role]
        : undefined;
      if (!wallet || wallet.address !== entry.address || !UUID.test(entry.challengeId) ||
          challengeIds.has(entry.challengeId) || !this.isLoginMessage(entry.message, wallet.address)) {
        throw new Error('ORD.NET returned an unexpected wallet challenge');
      }
      challengeIds.add(entry.challengeId);
      signedAddresses.add(wallet.address);
      try {
        const signature = Signer.sign(wallet.wif, wallet.address, entry.message);
        if (!Verifier.verifySignature(wallet.address, entry.message, signature)) throw new Error();
        return {
          address: wallet.address,
          challengeId: entry.challengeId,
          signature: Buffer.from(signature, 'base64').toString('hex'),
        };
      } catch {
        throw new Error('Could not sign the ORD.NET wallet challenge');
      }
    });
    if (!signedAddresses.has(ordinals.address) || !signedAddresses.has(payment.address)) {
      throw new Error('ORD.NET login challenge did not cover both configured addresses');
    }

    const data = await this.post('/auth/verify', { authRequestId: challenge.authRequestId, verifications });
    const expiresAt = Date.parse(data?.expiresAt);
    if (typeof data?.sessionToken !== 'string' || !TOKEN.test(data.sessionToken) ||
        !Number.isFinite(expiresAt) || expiresAt <= Date.now() + EXPIRY_MARGIN_MS ||
        !Array.isArray(data.walletBindings) || !data.walletBindings.some(binding =>
          binding.ordinalsAddress === ordinals.address && binding.paymentAddress === payment.address)) {
      throw new Error('ORD.NET returned an invalid session or wallet binding');
    }

    this.session = { token: data.sessionToken, expiresAt };
    return this.session.token;
  }

  private wallet(variable: string, wif?: string): Wallet {
    const address = process.env[variable]?.trim();
    const key = wif?.trim();
    if (!address || !key) throw new Error(`Configure ${variable} and its compressed mainnet WIF`);

    try {
      const proof = 'ORD.NET sales bot wallet configuration';
      if (!MAINNET_COMPRESSED_WIF.test(key) ||
          !Verifier.verifySignature(address, proof, Signer.sign(key, address, proof))) throw new Error();
    } catch {
      throw new Error(`The configured key does not match a supported Bitcoin mainnet address in ${variable}`);
    }
    return { address, wif: key };
  }

  private isLoginMessage(message: unknown, address: string): message is string {
    if (typeof message !== 'string' || !message.length || message.length > 8192) return false;
    if (message.startsWith('Sign in to ord.net at ')) return true;

    const lines = message.split(/\r?\n/);
    if (lines.length !== 6 || lines[0] !== 'ORD.NET wallet verification' ||
        lines[1] !== 'Domain: ord.net' || lines[2] !== `Address: ${address}` ||
        !/^Nonce: [0-9a-f]{32,128}$/i.test(lines[3]) ||
        !lines[4].startsWith('Issued At: ') || !lines[5].startsWith('Expiration Time: ')) return false;
    const issued = Date.parse(lines[4].slice('Issued At: '.length));
    const expires = Date.parse(lines[5].slice('Expiration Time: '.length));
    return Number.isFinite(issued) && issued <= Date.now() + 60_000 && expires > Date.now() && expires > issued;
  }

  private async post(route: '/auth/challenge' | '/auth/verify', body: object) {
    const response = await fetch(ORD_API + route, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 403 && route === '/auth/verify') {
      throw new Error('ORD.NET rejected the API wallet. Check its eligibility and confirmed payment-address balance.');
    }
    if (!response.ok) throw new Error(`ORD.NET ${route} returned HTTP ${response.status}`);
    return response.json();
  }
}
