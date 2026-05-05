// INSERT_YOUR_CODE
import mysql from 'mysql2/promise';

// You may want to get these from environment variables in real deployments
const wpDbConfig = {
  host: process.env.WP_DB_HOST || 'localhost',
  user: process.env.WP_DB_USER || 'root',
  password: process.env.WP_DB_PASSWORD || 'Pass@125',
  database: process.env.WP_DB_NAME || 'lab_db',
  port: process.env.WP_DB_PORT ? parseInt(process.env.WP_DB_PORT, 10) : 3306,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0
};

const wordpressDb = mysql.createPool(wpDbConfig);

export default wordpressDb;