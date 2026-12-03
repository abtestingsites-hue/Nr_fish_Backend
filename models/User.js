import bcrypt from 'bcryptjs';
import { pool } from '../configs/db.js';

// Function to create a new user in Supabase PostgreSQL
const createUser = async (name, email, password, cartItems = {}) => {
  const hashedPassword = await bcrypt.hash(password, 10);

  const query = `
    INSERT INTO users (name, email, password, cart_items)
    VALUES ($1, $2, $3, $4)
    RETURNING *;
  `;

  const values = [name, email, hashedPassword, JSON.stringify(cartItems)];

  try {
    const res = await pool.query(query, values);
    console.log('User created:', res.rows[0]);
    return res.rows[0];
  } catch (error) {
    console.error('Error creating user:', error.message);
    throw new Error('Error creating user');
  }
};

export default createUser;
