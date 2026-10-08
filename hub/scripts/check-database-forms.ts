import { chromium } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { formHtml, type PublicForm } from '../shared/databaseFormHtml';

const form: PublicForm = {
  name: 'Contact our team',
  thankYou: 'Thank you',
  fields: [
    { propertyId: 'title', label: 'Your name', help: 'How should we address you?', required: true, type: 'title' },
    { propertyId: 'email', label: 'Email address', help: '', required: true, type: 'email' },
    {
      propertyId: 'notes',
      label: 'What are you looking for?',
      help: 'A few details will help us respond.',
      required: false,
      type: 'text',
    },
    {
      propertyId: 'interest',
      label: 'Interest',
      help: '',
      required: false,
      type: 'select',
      options: [
        { id: 'sales', name: 'Sales' },
        { id: 'support', name: 'Support' },
      ],
    },
    { propertyId: 'phone', label: 'Phone', help: 'Include your country code.', required: false, type: 'phone' },
    { propertyId: 'number', label: 'Budget', help: '', required: false, type: 'number', min: 10, max: 100 },
    { propertyId: 'date', label: 'Date', help: '', required: false, type: 'date' },
    {
      propertyId: 'multiple',
      label: 'Topics',
      help: '',
      required: false,
      type: 'multi_select',
      options: [{ id: 'live', name: 'Live topic' }],
    },
    { propertyId: 'checkbox', label: 'Contact me', help: '', required: false, type: 'checkbox' },
  ],
};
const answers = {
  title: 'A & B',
  email: 'visitor@example.com',
  notes: '</textarea><script>kept as text</script>',
  interest: 'removed',
  phone: 'call me',
  number: '101',
  date: 'not a date',
  multiple: ['live', 'removed'],
  checkbox: true,
};
const errors = {
  interest: 'Choose an available option.',
  phone: 'Enter a valid phone number.',
  number: 'Enter a number within the allowed range.',
  date: 'Enter a valid date.',
  multiple: 'Choose available options.',
};
const browser = await chromium.launch({ headless: true });
try {
  const results = [];
  for (const width of [390, 1280])
    for (const colorScheme of ['light', 'dark'] as const)
      for (const invalid of [false, true]) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
        try {
          const page = await context.newPage();
          await page.route('**/*', (route) => route.abort());
          await page.setContent(formHtml(form, 'a'.repeat(64), false, invalid ? { answers, errors } : undefined));
          if (invalid) {
            assert.equal(await page.getByLabel('Your name').inputValue(), answers.title);
            assert.equal(await page.getByLabel('What are you looking for?').inputValue(), answers.notes);
            assert.equal(await page.getByLabel('Email address').inputValue(), answers.email);
            assert.equal(await page.getByLabel('Phone').inputValue(), answers.phone);
            assert.equal(await page.getByLabel('Budget').inputValue(), answers.number);
            assert.equal(await page.getByLabel('Date', { exact: true }).inputValue(), answers.date);
            assert.equal(await page.getByLabel('Interest').inputValue(), 'removed');
            assert.deepEqual(
              await page
                .getByLabel('Topics')
                .evaluate((s: HTMLSelectElement) => [...s.selectedOptions].map((o) => o.value).sort()),
              ['live', 'removed'],
            );
            assert.equal(await page.getByLabel('Contact me').isChecked(), true);
            assert.equal(await page.locator('[aria-invalid="true"]').count(), 5);
            assert.equal(await page.getByRole('alert').count(), 1);
            const linked = await page
              .locator('[aria-invalid="true"]')
              .evaluateAll((inputs) =>
                inputs.every((input) =>
                  (input.getAttribute('aria-describedby') ?? '')
                    .split(' ')
                    .some((id) => document.getElementById(id)?.classList.contains('error')),
                ),
              );
            assert.equal(linked, true);
            assert.equal(await page.locator('script').count(), 0);
          } else {
            await page.getByLabel('Your name').fill('A visitor');
            await page.getByLabel('Email address').fill('visitor@example.com');
          }
          const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
          await page.screenshot({
            path: `/tmp/atlas-form-${width}-${colorScheme}-${invalid ? 'errors' : 'normal'}.png`,
            fullPage: true,
          });
          results.push({
            width,
            colorScheme,
            invalid,
            violations: audit.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
            overflow,
          });
        } finally {
          await context.close();
        }
      }
  writeFileSync('/tmp/atlas-form-accessibility.json', JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
  if (results.some((r) => r.violations.length || r.overflow)) process.exitCode = 1;
} finally {
  await browser.close();
}
