import { PiUserCircle } from 'react-icons/pi';
import { useTranslation } from '@/hooks/useTranslation';
import type { BookRoomUser } from '@/services/bookroom/session';

interface UserInfoProps {
  user: BookRoomUser;
  server: string;
}

const UserInfo: React.FC<UserInfoProps> = ({ user, server }) => {
  const _ = useTranslation();
  return (
    <div className='flex flex-col items-center gap-x-5 gap-y-3 sm:flex-row sm:items-center'>
      <PiUserCircle
        aria-hidden='true'
        className='text-base-content/75 aspect-square h-16 w-16 shrink-0 sm:h-20 sm:w-20'
      />
      <div className='min-w-0 grow text-center sm:text-start'>
        <div className='flex flex-wrap items-center justify-center gap-2 sm:justify-start'>
          <h2 className='text-base-content text-xl font-bold tracking-tight sm:text-2xl' dir='auto'>
            {user.username}
          </h2>
          {user.isAdmin && (
            <span className='border-base-300 bg-base-200/80 text-base-content/85 eink-bordered inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium'>
              {_('Administrator')}
            </span>
          )}
        </div>
        {user.email && <p className='text-base-content/70 mt-0.5 text-sm'>{user.email}</p>}
        {server && (
          <p
            className='text-base-content/70 mt-1 break-all font-mono text-xs'
            title={_('Remote Address')}
          >
            {server}
          </p>
        )}
      </div>
    </div>
  );
};

export default UserInfo;
