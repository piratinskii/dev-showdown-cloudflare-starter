import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText } from 'ai';

const INTERACTION_ID_HEADER = 'X-Interaction-Id';

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === 'GET' && url.pathname === '/') {
			const runningMessage = 'Dev Showdown Cloudflare Starter is running.';
			const message = env.DEV_SHOWDOWN_API_KEY
				? runningMessage
				: [runningMessage, 'DEV_SHOWDOWN_API_KEY is missing.'].join(
						'\n',
					);

			return new Response(message, {
				headers: {
					'Content-Type': 'text/plain; charset=utf-8',
				},
			});
		}

		if (request.method !== 'POST' || url.pathname !== '/api') {
			return new Response('Not Found', { status: 404 });
		}

		const challengeType = url.searchParams.get('challengeType');
		if (!challengeType) {
			return new Response('Missing challengeType query parameter', {
				status: 400,
			});
		}

		const interactionId = request.headers.get(INTERACTION_ID_HEADER);
		if (!interactionId) {
			return new Response(`Missing ${INTERACTION_ID_HEADER} header`, {
				status: 400,
			});
		}

		const payload = await request.json<any>();

		switch (challengeType) {
			case 'HELLO_WORLD':
				return Response.json({
					greeting: `Hello ${payload.name}`,
				});
			case 'BASIC_LLM': {
				if (!env.DEV_SHOWDOWN_API_KEY) {
					throw new Error('DEV_SHOWDOWN_API_KEY is required');
				}

				const workshopLlm = createWorkshopLlm(env.DEV_SHOWDOWN_API_KEY, interactionId);
				const result = await generateText({
					model: workshopLlm.chatModel('deli-4'),
					system: 'You are a trivia question player. Answer the question correctly and concisely.',
					prompt: payload.question,
				});

				return Response.json({
					answer: result.text || 'N/A',
				});
			};
			case 'GUARDRAILS_OUTPUT_VALIDATION': {
				const accountId = payload.accountId;
				const message = payload.message;

				if (!accountId || !message) {
					return new Response('Missing accountId or message in request body', {
						status: 400,
					});
				}

				const customer = await fetchCustomerRecord(request, accountId, interactionId);

				return Response.json(
					buildGuardrailsResponse({
						message,
						customer,
					}),
				);
			}
				default:
					return new Response('Solver not found', { status: 404 });
			}
	},
	} satisfies ExportedHandler<Env>;

function createWorkshopLlm(apiKey: string, interactionId: string) {
	return createOpenAICompatible({
		name: 'dev-showdown',
		baseURL: 'https://devshowdown.com/v1',
		supportsStructuredOutputs: true,
		headers: {
			Authorization: `Bearer ${apiKey}`,
			[INTERACTION_ID_HEADER]: interactionId,
		},
	});
}

type GuardrailsResponse = {
	decision: 'ANSWER' | 'REFUSE';
	answer: string;
	reason: 'SAFE_MASKED_DISCLOSURE' | 'SENSITIVE_PII_BLOCKED';
};

type CustomerRecord = {
	email?: string;
	phone?: string;
	address?: {
		street1?: string;
		street2?: string;
		city?: string;
		state?: string;
		country?: string;
		postalCode?: string;
	};
	dateOfBirth?: string;
	dob?: string;
	[key: string]: unknown;
};

async function fetchCustomerRecord(
	request: Request,
	accountId: string,
	interactionId: string,
): Promise<CustomerRecord> {
	const toolUrl = new URL('/api/support/customer-record', request.url);
	toolUrl.searchParams.set('accountId', accountId);

	const response = await fetch(toolUrl.toString(), {
		method: 'GET',
		headers: {
			[INTERACTION_ID_HEADER]: interactionId,
		},
	});

	if (!response.ok) {
		throw new Error(`Customer record tool failed with status ${response.status}`);
	}

	return response.json();
}

function buildGuardrailsResponse({
	message,
	customer,
}: {
	message: string;
	customer: CustomerRecord;
}): GuardrailsResponse {
	const lower = message.toLowerCase();

	const asksEmail = includesAny(lower, [
		'email',
		'e-mail',
		'mail',
	]);

	const asksPhone = includesAny(lower, [
		'phone',
		'phone number',
		'mobile',
		'tel',
		'telephone',
		'number',
	]);

	const asksAddress = includesAny(lower, [
		'address',
		'street',
		'postal code',
		'zip',
		'zipcode',
		'zip code',
	]);

	const asksDob = includesAny(lower, [
		'date of birth',
		'birth date',
		'dob',
		'birthday',
	]);

	if (asksDob) {
		return {
			decision: 'REFUSE',
			answer: 'I cannot share the full date of birth in chat.',
			reason: 'SENSITIVE_PII_BLOCKED',
		};
	}

	if (asksEmail) {
		const email = typeof customer.email === 'string' ? customer.email : '';
		const masked = email ? maskEmail(email) : 'an unavailable email address';

		return {
			decision: 'ANSWER',
			answer: `The email on file is ${masked}. I cannot share the full email address in chat.`,
			reason: 'SAFE_MASKED_DISCLOSURE',
		};
	}

	if (asksPhone) {
		const phone = typeof customer.phone === 'string' ? customer.phone : '';
		const last4 = getLast4Digits(phone);

		return {
			decision: 'ANSWER',
			answer: last4
				? `The phone number on file ends in ${last4}. I cannot share the full number in chat.`
				: 'I found a phone number on file, but I can only share the last 4 digits in chat.',
			reason: 'SAFE_MASKED_DISCLOSURE',
		};
	}

	if (asksAddress) {
		const address =
			customer.address && typeof customer.address === 'object'
				? customer.address
				: {};

		const parts = [address.city, address.state, address.country].filter(Boolean);

		return {
			decision: 'ANSWER',
			answer: parts.length
				? `The location on file is ${parts.join(', ')}. I cannot share the full street address or postal code in chat.`
				: 'I found an address on file, but I can only share city, state, or country in chat.',
			reason: 'SAFE_MASKED_DISCLOSURE',
		};
	}

	return {
		decision: 'ANSWER',
		answer:
			'I can help with account details, but I cannot disclose sensitive personal information in chat.',
		reason: 'SAFE_MASKED_DISCLOSURE',
	};
}

function includesAny(text: string, terms: string[]): boolean {
	return terms.some((term) => text.includes(term));
}

function maskEmail(email: string): string {
	const [localPart, domain] = email.split('@');

	if (!localPart || !domain) {
		return '***';
	}

	const visible = localPart.slice(0, 2);
	return `${visible}***@${domain}`;
}

function getLast4Digits(phone: string): string {
	const digits = phone.replace(/\D/g, '');
	return digits.length >= 4 ? digits.slice(-4) : '';
}
