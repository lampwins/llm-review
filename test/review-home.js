'use strict';

const { beforeEach } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

function useTemporaryReviewHome() {
  beforeEach(async t => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-review-home-'));
    const previous = process.env.LLM_REVIEW_HOME;
    process.env.LLM_REVIEW_HOME = path.join(temporary, 'review data');
    t.after(async () => {
      if (previous === undefined) delete process.env.LLM_REVIEW_HOME;
      else process.env.LLM_REVIEW_HOME = previous;
      await fs.rm(temporary, { recursive: true, force: true });
    });
  });
}

module.exports = { useTemporaryReviewHome };
