import { Request, Response, Router } from 'express';
import { prisma } from '@chatechat/database';
import { GeminiService } from './gemini.service';
import { AuthTokenPayload, requireAuth, resolveAuthorizedOrgId } from '../auth/jwt.service';
import { chatRepository } from '../chat/chat-repository.service';

export const aiRouter = Router();

aiRouter.use(requireAuth);

/**
 * 1. GET /api/v1/ai/config
 * Retrieve AI settings and grounded knowledge for the authorized organization
 */
aiRouter.get('/config', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const orgId = resolveAuthorizedOrgId(authUser, req.query.organizationId as string | undefined);
  if (!orgId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    const aiConfig = await prisma.aiConfig.findUnique({
      where: { organizationId: orgId },
    });

    const ecommerceConfig = await prisma.ecommerceKnowledge.findUnique({
      where: { organizationId: orgId },
    });

    return res.json({
      success: true,
      data: {
        aiConfig: aiConfig || {
          isEnabled: false,
          model: 'gemini-2.5-flash',
          systemPrompt: 'သင်သည် မြန်မာအွန်လိုင်းဆိုင်၏ ဖော်ရွေသော AI အရောင်းလက်ထောက်ဖြစ်သည်။ ဝယ်သူမေးမြန်းသော ပစ္စည်းဈေးနှုန်း၊ ပို့ဆောင်ခနှင့် ငွေလွှဲအချက်အလက်များကို ယဉ်ကျေးသိမ်မွေ့စွာ ဖြေကြားပေးပါ။',
          temperature: 0.2,
          handoverKeywords: ['လူနဲ့ပြောချင်တယ်', 'လူနဲ့', 'အော်ဒါတင်ချင်တယ်', 'ဖုန်းနံပါတ်', 'လွှဲပြီးပါပြီ', 'agent', 'human', 'admin'],
        },
        ecommerceConfig: ecommerceConfig || {
          bankAccounts: {
            kpay: '09987654321 (ဒေါ်စုစုဝင်း)',
            wave: '09987654321 (ဒေါ်စုစုဝင်း)',
            aya: '09987654321 (ဒေါ်စုစုဝင်း)',
          },
          deliveryRates: {
            yangon: '၂၅၀၀ ကျပ် (၁-၂ ရက်၊ COD ရရှိပါသည်)',
            mandalay: '၃၅၀၀ ကျပ်',
            other: 'ကားဂိတ်ချောပို့ဖြင့် ဂိတ်အရောက် ပို့ဆောင်ပေးပါသည်',
          },
          standardFaq: {
            returnPolicy: 'ပစ္စည်းမှားယွင်းပါက ၃ ရက်အတွင်း မူလအတိုင်း အသစ်လဲလှယ်ပေးပါသည်။',
          },
        },
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 2. PUT /api/v1/ai/config
 * Update AI assistant configuration
 */
aiRouter.put('/config', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, isEnabled, model, systemPrompt, temperature, handoverKeywords } = req.body || {};
  const organizationId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    await chatRepository.ensureOrganization(organizationId);
    const updated = await prisma.aiConfig.upsert({
      where: { organizationId },
      create: {
        organizationId,
        isEnabled: !!isEnabled,
        model: model || 'gemini-2.5-flash',
        systemPrompt,
        temperature: temperature !== undefined ? Number(temperature) : 0.2,
        handoverKeywords: Array.isArray(handoverKeywords) ? handoverKeywords : [],
      },
      update: {
        ...(isEnabled !== undefined ? { isEnabled: !!isEnabled } : {}),
        ...(model ? { model } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(temperature !== undefined ? { temperature: Number(temperature) } : {}),
        ...(Array.isArray(handoverKeywords) ? { handoverKeywords } : {}),
      },
    });

    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 3. PUT /api/v1/ai/knowledge
 * Update grounded e-commerce knowledge (Bank Accounts, Delivery rates, FAQ)
 */
aiRouter.put('/knowledge', async (req: Request, res: Response) => {
  const authUser = (req as any).authUser as AuthTokenPayload;
  const { organizationId: reqOrg, bankAccounts, deliveryRates, standardFaq } = req.body || {};
  const organizationId = resolveAuthorizedOrgId(authUser, reqOrg);
  if (!organizationId) {
    return res.status(403).json({ success: false, error: 'Forbidden organization access' });
  }

  try {
    await chatRepository.ensureOrganization(organizationId);
    const updated = await prisma.ecommerceKnowledge.upsert({
      where: { organizationId },
      create: {
        organizationId,
        bankAccounts: bankAccounts || {},
        deliveryRates: deliveryRates || {},
        standardFaq: standardFaq || {},
      },
      update: {
        bankAccounts: bankAccounts || {},
        deliveryRates: deliveryRates || {},
        standardFaq: standardFaq || {},
      },
    });

    return res.json({ success: true, data: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 4. POST /api/v1/ai/test-reply
 * Live test playground for merchant/agent to test Burmese customer inputs
 */
aiRouter.post('/test-reply', async (req: Request, res: Response) => {
  const { messageText, kpay, wave, aya, ygnDeli, mdyDeli, systemPrompt } = req.body;

  try {
    const result = await GeminiService.generateTestReply(messageText, {
      kpay,
      wave,
      aya,
      ygnDeli,
      mdyDeli,
      systemPrompt,
    });

    res.json({
      success: true,
      input: messageText,
      reply: result.reply,
      detectedIntent: result.detectedIntent,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});
