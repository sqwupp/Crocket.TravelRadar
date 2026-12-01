import 'dotenv/config';
import { DataTypes, Op, Sequelize } from 'sequelize';

const sequelize = new Sequelize(process.env.DATABASE_URL, {
  dialect: 'postgres',
  logging: false,
  dialectOptions: process.env.DATABASE_SSL === 'true' ? { ssl: { rejectUnauthorized: false } } : {},
});

const User = sequelize.define(
  'User',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    email: { type: DataTypes.STRING, allowNull: false },
    password_hash: { type: DataTypes.STRING, allowNull: false },
    created_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  },
  { tableName: 'users', timestamps: false },
);

const Profile = sequelize.define(
  'Profile',
  {
    user_id: { type: DataTypes.INTEGER, primaryKey: true },
    display_name: DataTypes.STRING,
    username: DataTypes.STRING,
    avatar_url: DataTypes.TEXT,
    preferences: DataTypes.JSONB,
    notification_settings: DataTypes.JSONB,
    updated_at: DataTypes.DATE,
  },
  { tableName: 'profiles', timestamps: false },
);

const Aircraft = sequelize.define(
  'Aircraft',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    icao24: { type: DataTypes.STRING, allowNull: false },
    registration: DataTypes.STRING,
    model: DataTypes.STRING,
    manufacturer: DataTypes.STRING,
    airline: DataTypes.STRING,
    updated_at: DataTypes.DATE,
  },
  { tableName: 'aircraft', timestamps: false },
);

const Flight = sequelize.define(
  'Flight',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    flight_number: DataTypes.STRING,
    callsign: DataTypes.STRING,
    status: DataTypes.STRING,
    aircraft_id: DataTypes.INTEGER,
  },
  { tableName: 'flights', timestamps: false },
);

const Favorite = sequelize.define(
  'Favorite',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    user_id: { type: DataTypes.INTEGER, allowNull: false },
    flight_id: { type: DataTypes.INTEGER, allowNull: false },
    created_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW },
  },
  { tableName: 'favorites', timestamps: false },
);

const FlightPosition = sequelize.define(
  'FlightPosition',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    aircraft_id: { type: DataTypes.INTEGER, allowNull: false },
    latitude: DataTypes.DOUBLE,
    longitude: DataTypes.DOUBLE,
    altitude: DataTypes.DOUBLE,
    velocity: DataTypes.DOUBLE,
    heading: DataTypes.DOUBLE,
    vertical_rate: DataTypes.DOUBLE,
    recorded_at: DataTypes.DATE,
    callsign: DataTypes.STRING,
    origin_country: DataTypes.STRING,
    on_ground: DataTypes.BOOLEAN,
  },
  { tableName: 'flight_positions', timestamps: false },
);

const Airport = sequelize.define(
  'Airport',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    iata_code: DataTypes.STRING,
    icao_code: DataTypes.STRING,
    name: DataTypes.STRING,
    city: DataTypes.STRING,
    country: DataTypes.STRING,
    latitude: DataTypes.DOUBLE,
    longitude: DataTypes.DOUBLE,
    timezone: DataTypes.STRING,
  },
  { tableName: 'airports', timestamps: false },
);

Favorite.belongsTo(Flight, { foreignKey: 'flight_id', as: 'flight' });
Flight.belongsTo(Aircraft, { foreignKey: 'aircraft_id', as: 'aircraft' });
Flight.hasMany(Favorite, { foreignKey: 'flight_id', as: 'favorites' });
Aircraft.hasMany(FlightPosition, { foreignKey: 'aircraft_id', as: 'positions' });
FlightPosition.belongsTo(Aircraft, { foreignKey: 'aircraft_id', as: 'aircraft' });

export { sequelize, Op, User, Profile, Aircraft, Flight, Favorite, FlightPosition, Airport };
