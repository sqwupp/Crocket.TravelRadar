import 'dotenv/config';
import { parse } from 'csv-parse/sync';
import { sequelize, Airport } from './database.js';

const URL = 'https://davidmegginson.github.io/ourairports-data/airports.csv';

try {
  console.log('Скачиваю открытый каталог аэропортов OurAirports…');
  const response = await fetch(URL, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error(`Не удалось скачать CSV: HTTP ${response.status}`);
  const csv = await response.text();
  const records = parse(csv, { columns: true, skip_empty_lines: true, relax_quotes: true });
  const selected = records.filter((a) => a.type === 'large_airport' || a.type === 'medium_airport');
  console.log(`Получено ${selected.length} крупных и средних аэропортов. Записываю в PostgreSQL…`);
  const airports = selected.flatMap((airport) => {
    const latitude = Number(airport.latitude_deg);
    const longitude = Number(airport.longitude_deg);
    if (!airport.name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return [];
    return [
      {
        iata_code: airport.iata_code || null,
        icao_code: airport.icao_code || null,
        name: airport.name,
        city: airport.municipality || null,
        country: airport.iso_country || null,
        latitude,
        longitude,
        timezone: null,
      },
    ];
  });
  for (let offset = 0; offset < airports.length; offset += 500) {
    await Airport.bulkCreate(airports.slice(offset, offset + 500), { ignoreDuplicates: true });
  }
  const count = await Airport.count();
  console.log(
    `Готово. Обработано записей: ${airports.length}. Всего аэропортов в таблице: ${count}.`,
  );
} catch (error) {
  console.error('Импорт аэропортов не выполнен:', error.message);
  process.exitCode = 1;
} finally {
  await sequelize.close();
}
