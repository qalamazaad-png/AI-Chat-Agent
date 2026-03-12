/**
 * GMB AI Agent — Backend Server
 * Connects Google My Business API + Claude AI
 */

const express = require('express');
const session = require('express-session');
const { google } = require('googleapis');
const Anthropic = require('@anthropic-ai/sdk');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const app = express();
app.use(express.json());
app.use(cors({ origin: 'http://localhost:3000', credentials: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(session({
  secret: process.env.SESSION_SECRET || 'gmb-agent-secret-key',
  resave: false,
  saveUninitialized: false,
  cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 }
}));

// ─── OAuth2 Client Setup ────────────────────────────────────────────────────
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3001/auth/callback'
);

// GMB API Scopes
const SCOPES = [
  'https://www.googleapis.com/auth/business.manage',
  'https://www.googleapis.com/auth/plus.business.manage'
];

// ─── Anthropic Client ───────────────────────────────────────────────────────
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── Restaurant Context for AI ──────────────────────────────────────────────
const RESTAURANT_CONTEXT = `You are a professional AI support agent for a restaurant on Google My Business.
Your job is to:
1. Reply to customer reviews (warmly for positive, empathetically for negative)
2. Answer customer Q&A questions about the restaurant
3. Handle booking/reservation requests via chat
4. Provide restaurant info (hours, menu, location, parking, payment)

Always be friendly, concise (2-4 sentences), and represent the restaurant professionally.
Use the restaurant details provided in each request to personalize your responses.`;

// ─── Auth Routes ────────────────────────────────────────────────────────────
app.get('/auth/google', (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: SCOPES,
    prompt: 'consent'
  });
  res.redirect(url);
});

app.get('/auth/callback', async (req, res) => {
  const { code } = req.query;
  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    req.session.tokens = tokens;
    res.redirect('/?auth=success');
  } catch (err) {
    console.error('Auth error:', err);
    res.redirect('/?auth=error');
  }
});

app.get('/auth/status', (req, res) => {
  res.json({ authenticated: !!req.session.tokens });
});

app.post('/auth/logout', (req, res) => {
  req.session.destroy();
  res.json({ success: true });
});

// ─── Middleware: Require Auth ────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (!req.session.tokens) {
    return res.status(401).json({ error: 'Not authenticated. Please connect Google account first.' });
  }
  oauth2Client.setCredentials(req.session.tokens);
  next();
}

// ─── GMB API Routes ──────────────────────────────────────────────────────────

// GET all business locations
app.get('/api/locations', requireAuth, async (req, res) => {
  try {
    const mybusiness = google.mybusinessaccountmanagement({ version: 'v1', auth: oauth2Client });
    const accounts = await mybusiness.accounts.list();
    const accountList = accounts.data.accounts || [];

    const locations = [];
    for (const account of accountList) {
      const locApi = google.mybusinessbusinessinformation({ version: 'v1', auth: oauth2Client });
      const locs = await locApi.accounts.locations.list({
        parent: account.name,
        readMask: 'name,title,phoneNumbers,storefrontAddress,websiteUri,regularHours'
      });
      if (locs.data.locations) locations.push(...locs.data.locations);
    }
    res.json({ locations });
  } catch (err) {
    console.error('Locations error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET reviews for a location
app.get('/api/reviews/:accountId/:locationId', requireAuth, async (req, res) => {
  try {
    const { accountId, locationId } = req.params;
    const reviewsApi = google.mybusiness({ version: 'v4', auth: oauth2Client });
    const response = await reviewsApi.accounts.locations.reviews.list({
      parent: `accounts/${accountId}/locations/${locationId}`
    });
    res.json({ reviews: response.data.reviews || [] });
  } catch (err) {
    console.error('Reviews error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST reply to a review
app.post('/api/reviews/:accountId/:locationId/:reviewId/reply', requireAuth, async (req, res) => {
  try {
    const { accountId, locationId, reviewId } = req.params;
    const { comment } = req.body;
    const reviewsApi = google.mybusiness({ version: 'v4', auth: oauth2Client });
    await reviewsApi.accounts.locations.reviews.updateReply({
      name: `accounts/${accountId}/locations/${locationId}/reviews/${reviewId}`,
      requestBody: { comment }
    });
    res.json({ success: true, message: 'Reply posted to Google My Business!' });
  } catch (err) {
    console.error('Reply error:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET Q&A for a location
app.get('/api/qa/:locationId', requireAuth, async (req, res) => {
  try {
    const { locationId } = req.params;
    const qaApi = google.mybusinessqanda({ version: 'v1', auth: oauth2Client });
    const response = await qaApi.locations.questions.list({
      parent: `locations/${locationId}`
    });
    res.json({ questions: response.data.questions || [] });
  } catch (err) {
    console.error('Q&A error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST answer to a Q&A question
app.post('/api/qa/:locationId/:questionId/answer', requireAuth, async (req, res) => {
  try {
    const { locationId, questionId } = req.params;
    const { text } = req.body;
    const qaApi = google.mybusinessqanda({ version: 'v1', auth: oauth2Client });
    await qaApi.locations.questions.answers.upsert({
      parent: `locations/${locationId}/questions/${questionId}`,
      requestBody: { answer: { text } }
    });
    res.json({ success: true, message: 'Answer posted to GMB Q&A!' });
  } catch (err) {
    console.error('Q&A answer error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── AI Routes ───────────────────────────────────────────────────────────────

// AI: Generate review reply
app.post('/api/ai/review-reply', async (req, res) => {
  try {
    const { reviewText, rating, restaurantName, restaurantInfo } = req.body;
    const sentiment = rating >= 4 ? 'positive' : rating === 3 ? 'neutral' : 'negative';

    const prompt = `Generate a ${sentiment} review reply for this Google review:
Rating: ${rating}/5 stars
Review: "${reviewText}"
Restaurant: ${restaurantName}
Additional info: ${restaurantInfo || ''}

Reply should be 2-3 sentences, warm and professional. Sign off as "The ${restaurantName} Team".`;

    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 300,
      system: RESTAURANT_CONTEXT,
      messages: [{ role: 'user', content: prompt }]
    });

    res.json({ reply: response.content[0].text });
  } catch (err) {
    console.error('AI review error:', err);
    res.status(500).json({ error: err.message });
  }
});

// AI: Answer Q&A question
app.post('/api/ai/answer-question', async (req, res) => {
  try {
    const { question, restaurantName, restaurantInfo } = req.body;

    const prompt = `Answer this customer question about our restaurant for Google My Business Q&A:
Question: "${question}"
Restaurant: ${restaurantName}
Restaurant Details: ${restaurantInfo}

Provide a helpful, accurate, concise answer (2-3 sentences).`;

    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 300,
      system: RESTAURANT_CONTEXT,
      messages: [{ role: 'user', content: prompt }]
    });

    res.json({ answer: response.content[0].text });
  } catch (err) {
    console.error('AI Q&A error:', err);
    res.status(500).json({ error: err.message });
  }
});

// AI: Chat support agent
app.post('/api/ai/chat', async (req, res) => {
  try {
    const { message, conversationHistory, restaurantInfo } = req.body;

    const messages = [
      ...(conversationHistory || []),
      { role: 'user', content: message }
    ];

    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 500,
      system: `${RESTAURANT_CONTEXT}\n\nRestaurant Details:\n${restaurantInfo}`,
      messages
    });

    res.json({
      reply: response.content[0].text,
      updatedHistory: [
        ...(conversationHistory || []),
        { role: 'user', content: message },
        { role: 'assistant', content: response.content[0].text }
      ]
    });
  } catch (err) {
    console.error('AI chat error:', err);
    res.status(500).json({ error: err.message });
  }
});

// AI: Auto-reply all pending reviews
app.post('/api/ai/auto-reply-all', requireAuth, async (req, res) => {
  try {
    const { reviews, restaurantName, restaurantInfo } = req.body;
    const results = [];

    for (const review of reviews) {
      const prompt = `Write a ${review.rating >= 4 ? 'grateful' : 'empathetic'} reply for this review:
"${review.comment}"
Rating: ${review.rating}/5`;

      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 200,
        system: RESTAURANT_CONTEXT,
        messages: [{ role: 'user', content: prompt }]
      });

      results.push({
        reviewId: review.reviewId,
        generatedReply: response.content[0].text
      });
    }

    res.json({ results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Booking Routes ──────────────────────────────────────────────────────────

// In-memory bookings store (replace with DB in production)
const bookings = [];

app.get('/api/bookings', (req, res) => {
  res.json({ bookings });
});

app.post('/api/bookings', async (req, res) => {
  try {
    const { name, phone, date, time, guests, occasion } = req.body;
    const booking = {
      id: Date.now().toString(),
      name, phone, date, time, guests, occasion,
      status: 'confirmed',
      createdAt: new Date().toISOString(),
      source: req.body.source || 'manual'
    };
    bookings.unshift(booking);

    // Send AI confirmation message
    const confirmMsg = await anthropic.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 150,
      messages: [{
        role: 'user',
        content: `Write a brief booking confirmation message for ${name}, table for ${guests} on ${date} at ${time}. Keep it warm, 1-2 sentences.`
      }]
    });

    res.json({
      booking,
      confirmationMessage: confirmMsg.content[0].text
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/bookings/:id', (req, res) => {
  const idx = bookings.findIndex(b => b.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Booking not found' });
  bookings[idx] = { ...bookings[idx], ...req.body };
  res.json({ booking: bookings[idx] });
});

app.delete('/api/bookings/:id', (req, res) => {
  const idx = bookings.findIndex(b => b.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Booking not found' });
  bookings.splice(idx, 1);
  res.json({ success: true });
});

// ─── Start Server ────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`
  ╔══════════════════════════════════════╗
  ║   GMB AI Agent Server Running        ║
  ║   http://localhost:${PORT}              ║
  ║                                      ║
  ║   Auth: http://localhost:${PORT}/auth/google ║
  ╚══════════════════════════════════════╝
  `);
});

module.exports = app;
