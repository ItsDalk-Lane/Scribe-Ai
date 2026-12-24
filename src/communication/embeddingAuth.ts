import { fromIni } from '@aws-sdk/credential-provider-ini';
import { Sha256 } from '@smithy/core/checksum';
import { HttpRequest } from '@smithy/core/protocols';
import { SignatureV4 } from '@smithy/signature-v4';
import { GoogleAuth } from 'google-auth-library';
import type { Credential } from '@earendil-works/pi-ai';
import type { EmbeddingRoute } from './embeddingConnection';

/** Use the SDK identity selected on the provider. Keep actual inference on Scribe's HTTP transport. */
export async function signedBedrockHeaders(url: URL, method: string, headers: Record<string, string>, profile?: string, body?: string) {
	const region = /^bedrock(?:-runtime)?\.([a-z0-9-]+)\.amazonaws\.com$/u.exec(url.hostname)?.[1];
	if (!region || url.protocol !== 'https:' || url.port) throw new Error('Invalid Bedrock address.');
	if (!profile?.trim()) throw new Error('Select an AWS profile or supply a Bedrock API key.');
	const signer = new SignatureV4({ credentials: fromIni({ profile }), service: 'bedrock', region, sha256: Sha256 });
	const request = new HttpRequest({ protocol: url.protocol, hostname: url.hostname, method, path: url.pathname,
		headers: { ...headers, host: url.host }, query: Object.fromEntries(url.searchParams), body });
	const signed = await signer.sign(request);
	return signed.headers;
}

export async function vertexHeaders(credential: Credential) {
	if (credential.type !== 'api_key' || !credential.env?.GOOGLE_CLOUD_PROJECT ||
		(!credential.env.GOOGLE_APPLICATION_CREDENTIALS && !credential.env.GOOGLE_CLOUD_LOCATION)) throw new Error('Google Cloud credentials required.');
	const auth = new GoogleAuth({
		keyFile: credential.env.GOOGLE_APPLICATION_CREDENTIALS,
		projectId: credential.env.GOOGLE_CLOUD_PROJECT,
		scopes: ['https://www.googleapis.com/auth/cloud-platform'],
	});
	const token = await auth.getAccessToken();
	if (!token) throw new Error('Google Cloud authorization failed.');
	return { authorization: 'Bearer ' + token };
}

export async function embeddingHeaders(provider: string, { api, endpoint, local, gatewayId: gateway }: EmbeddingRoute, credential: Credential | undefined, body: string) {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	const url = new URL(endpoint);
	const key = credential?.type === 'api_key' ? credential.key?.trim() : undefined;
	if (credential?.type === 'oauth' && credential.expires > Date.now()
		&& ((provider === 'openrouter' && url.origin === 'https://openrouter.ai') || api === 'vertex' || provider === 'azure')) {
		headers.authorization = 'Bearer ' + credential.access;
	} else if (key) {
		if (api === 'gemini' || api === 'vertex') headers['x-goog-api-key'] = key;
		else if (provider === 'azure') headers['api-key'] = key;
		else if (provider === 'baseten' && url.hostname.endsWith('.api.baseten.co')) headers.authorization = 'Api-Key ' + key;
		else headers.authorization = 'Bearer ' + key;
	} else if (api === 'bedrock' && credential?.type === 'api_key') {
		return signedBedrockHeaders(url, 'POST', headers, credential.env?.AWS_PROFILE, body);
	} else if (api === 'vertex' && credential?.type === 'api_key') {
		return { ...headers, ...await vertexHeaders(credential) };
	} else if (!local || credential) throw new Error('Embedding API key required.');
	if (provider === 'cloudflare-ai-gateway' && url.hostname === 'api.cloudflare.com') {
		const gatewayId = gateway || (credential?.type === 'api_key' && credential.env?.CLOUDFLARE_GATEWAY_ID);
		if (!gatewayId || !/^[\w-]+$/u.test(gatewayId)) throw new Error('Cloudflare gateway ID required.');
		headers['cf-aig-gateway-id'] = gatewayId;
	}
	return headers;
}
