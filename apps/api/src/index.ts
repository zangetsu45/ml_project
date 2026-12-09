import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from './app.ts';
import { importWorkbook } from '../../../scripts/import-workbook/index.ts';

const port = Number(process.env.PORT) || 3001;
const { app, repo, db } = createApp();

if (repo.listRetailers(undefined, 1).length === 0) {
  const workbookPath = path.resolve(process.cwd(), 'Marico_Synthetic_Data.xlsx');
  if (fs.existsSync(workbookPath)) {
    db.close();
    const report = importWorkbook(workbookPath);
    console.log('Auto-seeded database from workbook:', report.counts);
    const reloaded = createApp();
    reloaded.app.listen(port, () => {
      console.log(`Marico AI Telecalling API listening on http://localhost:${port}`);
    });
  } else {
    app.listen(port, () => {
      console.log(`Marico AI Telecalling API listening on http://localhost:${port}`);
    });
  }
} else {
  app.listen(port, () => {
    console.log(`Marico AI Telecalling API listening on http://localhost:${port}`);
  });
}
