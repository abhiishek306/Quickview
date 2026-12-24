import { logger } from '../services/logger.js';
import { getLedgerBalances } from '../services/ledger.js';

export const getLedgerAccountBalances = async (req, res) => {
  try {
    const balances = await getLedgerBalances();
    return res.json({ success: true, balances });
  } catch (error) {
    logger.error({ error }, 'Failed loading ledger account balances');
    return res.status(500).json({ success: false, message: 'Unable to load ledger balances.' });
  }
};
